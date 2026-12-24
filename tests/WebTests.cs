using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace CheerTts.Tests
{
    static class WebTests
    {
        /// <summary>Starts a bot with its web server, for a test that visits it.</summary>
        static Task Visit(Func<Bot, HttpClient, Task> test)
        {
            return Bot.Try(new { elevenlabs = new { apiKey = "test-key-1234" } }, async bot =>
            {
                Web web;
                int port;
                while (true)
                {
                    port = FakeServer.FreePort();
                    web = new Web(bot.App, port);
                    try
                    {
                        web.Start();
                        break;
                    }
                    catch (HttpListenerException)
                    {
                        // Another test just took that port.
                    }
                }
                using (var http = new HttpClient { BaseAddress = new Uri("http://127.0.0.1:" + port) }) await test(bot, http);
                web.Stop();
            });
        }

        static async Task<int> Post(HttpClient http, string path, string type, byte[] body, string origin = null)
        {
            var request = new HttpRequestMessage(HttpMethod.Post, path) { Content = new ByteArrayContent(body) };
            request.Content.Headers.TryAddWithoutValidation("Content-Type", type);
            if (origin != null) request.Headers.Add("Origin", origin);
            using (var response = await http.SendAsync(request)) return (int)response.StatusCode;
        }

        static async Task<int> Get(HttpClient http, string path, string host = null)
        {
            var request = new HttpRequestMessage(HttpMethod.Get, path);
            request.Headers.Host = host;
            using (var response = await http.SendAsync(request)) return (int)response.StatusCode;
        }

        [Test("web server: serves pages, hides the key and refuses other sites")]
        public static Task Pages()
        {
            return Visit(async (bot, http) =>
            {
                Check.True(!Json.Write(bot.State).Contains("test-key"), "no key");
                foreach (var path in new[] { "/", "/overlay", "/overlay?preview", "/api/ping" }) Check.Same(200, await Get(http, path), path);
                foreach (var path in new[] { "/CheerTts.exe", "/data/config.json", "/files/..%2fconfig.json", "/files/nope.png", "/audio/nope", "/api/events" }) Check.Same(404, await Get(http, path), path);
                Check.Same(403, await Get(http, "/", "evil.example"));

                Func<string, string, string, Task<int>> act = (body, type, origin) => Post(http, "/api/action", type, Encoding.UTF8.GetBytes(body), origin);
                var home = http.BaseAddress.ToString().TrimEnd('/');
                const string skip = "{\"type\":\"skip\"}";
                Check.Same(200, await act(skip, "application/json", home));
                Check.Same(403, await act(skip, "application/json", "https://evil.example"));
                Check.Same(415, await act(skip, "text/plain", null));
                Check.Same(404, await act("{\"type\":\"GetHashCode\"}", "application/json", null));
                foreach (var bad in new[] { "nope", "", "[1]", "null" }) Check.Same(400, await act(bad, "application/json", null), bad);
                Check.Same(400, await act("{\"type\":\"" + new string('x', 300 * 1024) + "\"}", "application/json", null), "too long");
            });
        }

        [Test("web server: the pages' own scripts may run, and nothing else")]
        public static Task Scripts()
        {
            return Visit(async (bot, http) =>
            {
                Check.Matches("^[0-9a-f]{12}$", bot.State.TextAt("pageVersion"));
                foreach (var path in new[] { "/", "/overlay" })
                {
                    using (var response = await http.GetAsync(path))
                    {
                        var page = await response.Content.ReadAsStringAsync();
                        var policy = response.Headers.GetValues("Content-Security-Policy").Single();
                        Check.Same(2, Regex.Matches(page, "<script").Count, path);
                        Check.Same(2, Regex.Matches(policy, "'sha256-").Count, path);
                        Check.True(!page.Contains("shared.html -->") && page.Contains("EventSource"), "the shared part is in " + path);
                        Check.True(!Regex.IsMatch(policy, "script-src[^;]*unsafe"), "no other scripts");
                        Check.Same(path == "/overlay", policy.Contains("https:"), "only the overlay may load pictures from other sites");
                    }
                }
            });
        }

        [Test("web server: takes uploads that really are pictures or sounds")]
        public static Task Uploads()
        {
            return Visit(async (bot, http) =>
            {
                Func<string, string, byte[], Task<int>> upload = (query, type, body) => Post(http, "/api/upload?" + query, type, body);
                var png = new byte[] { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0 };
                Check.Same(400, await upload("to=image", "image/png", Encoding.ASCII.GetBytes("<svg onload=alert(1)>")));
                Check.Same(400, await upload("to=image", "image/png", new byte[0]));
                Check.Same(400, await upload("to=image", "image/png", png.Concat(new byte[11 * 1024 * 1024]).ToArray()), "too big");
                Check.Same(415, await upload("to=image", "text/plain", png));
                Check.Same(200, await upload("to=image", "image/png", png));
                Check.Same(200, await upload("to=voice&voice=1", "image/png", png));
                Check.Same(200, await upload("to=sound&ms=1500", "audio/mpeg", Encoding.ASCII.GetBytes("ID3 pretend mp3")));
                Check.Same(Check.List("custom", 1500), Check.List(bot.Look.Sound, bot.Look.SoundMs));
                var files = new[] { bot.Look.Image, bot.Voices[0].Image, bot.Look.SoundFile };
                foreach (var file in files) Check.Same(200, await Get(http, "/files/" + file), file);
                Check.Same(png, await http.GetByteArrayAsync("/files/" + files[0]));
                await bot.Do("resetLook");
                Check.Same(files[0], bot.Look.Image, "resetting the look keeps uploads");
                await bot.Do("removeFile", new { from = "image" });
                await bot.Do("removeFile", new { from = "voice", voiceId = 1 });
                await bot.Do("removeFile", new { from = "sound" });
                foreach (var file in files) Check.True(!File.Exists(Path.Combine(bot.App.FileFolder, file)), file + " is gone");
            });
        }

        [Test("web server: tells pages what happens, and notices when they close")]
        public static Task Events()
        {
            return Visit(async (bot, http) =>
            {
                using (var stream = new StreamReader(await http.GetStreamAsync("/api/events?role=overlay&client=test-page-1")))
                {
                    Check.Same("event: state", await stream.ReadLineAsync());
                    Check.Matches("^data: {\"pageVersion\"", await stream.ReadLineAsync());
                    Check.Same(true, bot.State.At("overlayOpen"));
                    Check.Same(200, await Post(http, "/api/ready", "application/json", Encoding.UTF8.GetBytes("{\"clientId\":\"test-page-1\",\"ready\":true}")));
                    bot.Cheer("ann", "hello 😀");
                    string line;
                    do line = await stream.ReadLineAsync(); while (line != "event: speak");
                    var message = Json.Parse((await stream.ReadLineAsync()).Substring(6));
                    Check.Same("hello 😀", message.At("text"));
                    Check.Same("fake mp3", await http.GetStringAsync(message.TextAt("audioUrl")));
                }
                await Check.Until(() => !bot.State.FlagAt("overlayOpen") && bot.Current == null, "the page to be gone");
            });
        }
    }
}

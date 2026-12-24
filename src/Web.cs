// The local web server behind the dashboard and the OBS overlay.

using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web;

namespace CheerTts
{
    sealed class Web
    {
        const int MaxJson = 256 * 1024;
        const int MaxFile = 10 * 1024 * 1024;

        static readonly Dictionary<string, string> FileTypes = new Dictionary<string, string>
        {
            { ".png", "image/png" }, { ".gif", "image/gif" }, { ".webp", "image/webp" }, { ".jpg", "image/jpeg" },
            { ".mp3", "audio/mpeg" }, { ".wav", "audio/wav" }, { ".ogg", "audio/ogg" },
        };

        readonly App app;
        readonly HttpListener listener = new HttpListener();
        readonly string dashboard = LoadPage("dashboard.html"), overlay = LoadPage("overlay.html");

        public Web(App app, int port)
        {
            this.app = app;
            app.PageVersion = Hash(dashboard + overlay, "hex").Substring(0, 12); // tells pages left open during an update to reload
            listener.Prefixes.Add("http://127.0.0.1:" + port + "/"); // keeps this reachable from this computer only
        }

        /// <summary>Throws HttpListenerException if another program is using the port.</summary>
        public void Start()
        {
            listener.Start();
            Listen().Forget();
        }

        public void Stop()
        {
            listener.Abort();
        }

        async Task Listen()
        {
            while (listener.IsListening)
            {
                try
                {
                    Answer(await listener.GetContextAsync()).Forget();
                }
                catch (Exception)
                {
                    if (listener.IsListening) throw;
                }
            }
        }

        // ---------------------------------------------------------------- pages

        /// <summary>The pages are inside the program. Both of them use what's in shared.html.</summary>
        static string LoadPage(string name)
        {
            return ReadPage(name).Replace("<!-- shared.html -->", ReadPage("shared.html"));
        }

        static string ReadPage(string name)
        {
            using (var reader = new StreamReader(Assembly.GetExecutingAssembly().GetManifestResourceStream(name)))
            {
                return reader.ReadToEnd().Replace("\r\n", "\n"); // like browsers do before they check the hashes below
            }
        }

        static string Hash(string text, string format)
        {
            using (var sha = SHA256.Create())
            {
                var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(text));
                return format == "hex" ? BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant() : Convert.ToBase64String(hash);
            }
        }

        /// <summary>Only the page's own scripts may run, so nothing in a cheer ever could.</summary>
        static string SecurityPolicy(string page = "", string elsewhere = "")
        {
            var scripts = Regex.Matches(page, "<script[^>]*>(.*?)</script>", RegexOptions.Singleline).Cast<Match>().Select(script => " 'sha256-" + Hash(script.Groups[1].Value, "base64") + "'");
            return "default-src 'self'; script-src 'self'" + string.Concat(scripts) + "; style-src 'self' 'unsafe-inline'" + elsewhere +
                "; img-src 'self' data:" + elsewhere + "; font-src 'self' data:" + elsewhere + "; frame-ancestors 'self'";
        }

        // ---------------------------------------------------------------- answers

        static async Task Send(HttpListenerResponse response, int status, string type, byte[] body, string policy = null, string cache = "no-store")
        {
            response.StatusCode = status;
            SetHeaders(response, type, policy, cache);
            response.ContentLength64 = body.Length;
            await response.OutputStream.WriteAsync(body, 0, body.Length);
            response.Close();
        }

        static void SetHeaders(HttpListenerResponse response, string type, string policy, string cache)
        {
            response.ContentType = type;
            response.Headers["X-Content-Type-Options"] = "nosniff";
            response.Headers["Referrer-Policy"] = "no-referrer";
            response.Headers["Content-Security-Policy"] = policy ?? SecurityPolicy();
            response.Headers["Cache-Control"] = cache;
        }

        static Task SendJson(HttpListenerResponse response, int status, object body)
        {
            return Send(response, status, "application/json", Encoding.UTF8.GetBytes(Json.Write(body)));
        }

        static Task SendError(HttpListenerResponse response, int status, string error)
        {
            return SendJson(response, status, new { error });
        }

        static Task SendPage(HttpListenerResponse response, string page, string elsewhere = "")
        {
            return Send(response, 200, "text/html; charset=utf-8", Encoding.UTF8.GetBytes(page), SecurityPolicy(page, elsewhere), "no-cache");
        }

        static async Task<byte[]> ReadBody(HttpListenerRequest request, int limit)
        {
            var body = new MemoryStream();
            var buffer = new byte[64 * 1024];
            long size = 0;
            int count;
            while ((count = await request.InputStream.ReadAsync(buffer, 0, buffer.Length)) > 0)
            {
                size += count;
                if (size <= limit) body.Write(buffer, 0, count);
            }
            if (size > limit) throw new UserError("That file is too big. The limit is " + Math.Round(limit / 1024.0 / 1024) + " MB.");
            return body.ToArray();
        }

        async Task Answer(HttpListenerContext context)
        {
            var response = context.Response;
            var status = 500;
            var message = "Something went wrong. Check the Cheer TTS window for details.";
            try
            {
                await Handle(context.Request, response);
                return;
            }
            catch (UserError error)
            {
                status = 400;
                message = error.Message;
            }
            catch (HttpListenerException)
            {
                return; // the page closed before it got its answer
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error);
            }
            try
            {
                await SendError(response, status, message);
            }
            catch (Exception)
            {
                response.Abort();
            }
        }

        async Task Handle(HttpListenerRequest request, HttpListenerResponse response)
        {
            // Only answer to our own address, and only take commands from our own pages. Without this,
            // any website open in the streamer's browser could control the bot.
            var host = request.Headers["Host"] ?? "";
            var origin = request.Headers["Origin"];
            if (!Regex.IsMatch(host, @"^(127\.0\.0\.1|localhost)(:[0-9]+)?\z") || (request.HttpMethod != "GET" && !string.IsNullOrEmpty(origin) && origin != "http://" + host))
            {
                await SendError(response, 403, "Forbidden");
                return;
            }
            var address = request.RawUrl.Split(new[] { '?' }, 2);
            var path = address[0];
            var query = HttpUtility.ParseQueryString(address.Length > 1 ? address[1] : "");
            if (request.HttpMethod == "GET") await Get(response, path, query);
            else if (request.HttpMethod == "POST") await Post(request, response, path, query);
            else await SendError(response, 405, "Method not allowed");
        }

        async Task Get(HttpListenerResponse response, string path, NameValueCollection query)
        {
            if (path == "/")
            {
                await SendPage(response, dashboard);
                return;
            }
            if (path == "/overlay")
            {
                await SendPage(response, overlay, " https:"); // the streamer's own CSS may use web fonts and pictures
                return;
            }
            if (path == "/api/ping")
            {
                await SendJson(response, 200, new { app = "cheer-tts" });
                return;
            }
            if (path == "/api/events" && Regex.IsMatch(query["client"] ?? "", @"^[a-zA-Z0-9_-]{8,64}\z"))
            {
                await SendEvents(response, query["client"], query["role"] == "overlay" ? "overlay" : "dashboard");
                return;
            }
            if (path.StartsWith("/audio/", StringComparison.Ordinal))
            {
                var audio = app.AudioFor(path.Substring(7));
                if (audio != null)
                {
                    await Send(response, 200, Encoding.ASCII.GetString(audio, 0, Math.Min(4, audio.Length)) == "RIFF" ? "audio/wav" : "audio/mpeg", audio);
                    return;
                }
            }
            var name = Regex.Match(path, @"^/files/([a-zA-Z0-9_-]+(\.(?:png|gif|webp|jpg|mp3|wav|ogg)))\z");
            if (name.Success)
            {
                var file = Path.Combine(app.FileFolder, name.Groups[1].Value);
                if (File.Exists(file))
                {
                    await Send(response, 200, FileTypes[name.Groups[2].Value], File.ReadAllBytes(file), null, "no-cache");
                    return;
                }
            }
            await SendError(response, 404, "Not found");
        }

        async Task Post(HttpListenerRequest request, HttpListenerResponse response, string path, NameValueCollection query)
        {
            var type = request.ContentType ?? "";
            if (path == "/api/upload")
            {
                // These types force browsers to ask permission first, which other sites won't get.
                if (!Regex.IsMatch(type, "^(image|audio)/"))
                {
                    await SendError(response, 415, "Use an image or a sound file.");
                    return;
                }
                var to = query["to"] == "sound" || query["to"] == "voice" ? query["to"] : "image";
                app.SaveFile(to, ToNumber(query["voice"]), ToNumber(query["ms"]), await ReadBody(request, MaxFile));
                await SendJson(response, 200, new { ok = true });
                return;
            }
            if (!Regex.IsMatch(type, @"^application/json\b"))
            {
                await SendError(response, 415, "Expected JSON");
                return;
            }
            var text = Encoding.UTF8.GetString(await ReadBody(request, MaxJson));
            object body = null;
            try
            {
                body = Json.Parse(text);
            }
            catch (FormatException)
            {
                // Told below.
            }
            if (!(body is IDictionary<string, object>))
            {
                await SendError(response, 400, "Bad JSON");
                return;
            }
            var known = true;
            if (path == "/api/ready") app.SetPageReady(body.TextAt("clientId"), body.FlagAt("ready"));
            else if (path == "/api/playback") app.Playback(body);
            else known = path == "/api/action" && await app.Act(body.TextAt("type"), body);
            if (known) await SendJson(response, 200, new { ok = true });
            else await SendError(response, 404, "Not found");
        }

        static double? ToNumber(string text)
        {
            double number;
            return double.TryParse(text, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out number) ? number : (double?)null;
        }

        /// <summary>Keeps the connection open and tells the page what's happening, as it happens.</summary>
        async Task SendEvents(HttpListenerResponse response, string id, string role)
        {
            SetHeaders(response, "text/event-stream", null, "no-store");
            response.SendChunked = true;
            var closed = false;
            var lastWrite = Task.FromResult(true) as Task;
            Func<Task, string, Task> writeAfter = async (before, text) =>
            {
                await before;
                if (closed) return;
                try
                {
                    var bytes = Encoding.UTF8.GetBytes(text);
                    await response.OutputStream.WriteAsync(bytes, 0, bytes.Length);
                }
                catch (Exception)
                {
                    closed = true;
                }
            };
            Action<string> write = text => lastWrite = writeAfter(lastWrite, text); // one at a time and in order
            var page = new Page { Id = id, Role = role, Send = (name, data) => write("event: " + name + "\ndata: " + Json.Write(data) + "\n\n") };
            app.AddPage(page);
            // Writing is the only way to find out that a page has closed.
            while (!closed && listener.IsListening)
            {
                await Task.Delay(1000);
                write(": hi\n\n");
                await lastWrite;
            }
            app.RemovePage(page);
            response.Abort();
        }
    }
}

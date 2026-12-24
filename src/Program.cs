using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace CheerTts
{
    static class Program
    {
        const int AlreadyRunning = 2; // start.bat closes its window when it gets this

        static int Main(string[] arguments)
        {
            var result = 0;
            Loop.Run(async () => result = await Run(arguments));
            return result;
        }

        static string Setting(string name)
        {
            return Environment.GetEnvironmentVariable(name) ?? "";
        }

        /// <summary>By default Windows only allows two connections at a time to one place.</summary>
        public static void AllowConnections()
        {
            ServicePointManager.DefaultConnectionLimit = 50;
            ServicePointManager.Expect100Continue = false;
        }

        static async Task<int> Run(string[] arguments)
        {
            AllowConnections();
            try
            {
                Console.OutputEncoding = Encoding.UTF8;
            }
            catch (IOException)
            {
                // There's no window to write in.
            }
            var folder = AppDomain.CurrentDomain.BaseDirectory;
            int port;
            if (!int.TryParse(Setting("PORT"), out port)) port = 4747;
            var address = "http://127.0.0.1:" + port;
            var overlayFile = Path.Combine(folder, "obs-overlay.html");
            Action openDashboard = () =>
            {
                if (!arguments.Contains("--no-open")) Process.Start(address);
            };

            var app = new App(new AppOptions
            {
                DataFolder = Setting("DATA_DIR") != "" ? Setting("DATA_DIR") : Path.Combine(folder, "data"),
                ElevenLabsUrl = Setting("ELEVENLABS_BASE_URL"),
                TwitchUrl = Setting("TWITCH_WS_URL"),
                Port = port,
                OverlayFile = port == 4747 && File.Exists(overlayFile) ? overlayFile : "", // that file looks for the bot on 4747
            });
            try
            {
                new Web(app, port).Start();
            }
            catch (HttpListenerException)
            {
                // Something else has the port. See below.
                port = 0;
            }
            if (port == 0)
            {
                if (await IsCheerTts(address))
                {
                    Console.WriteLine("Cheer TTS is already running. Opening the dashboard.");
                    openDashboard();
                    return AlreadyRunning;
                }
                Console.Error.WriteLine("Another program is using " + address + ". Close it, or set the PORT environment variable to a different number.");
                return 1;
            }
            app.Start();
            Console.WriteLine(@"
  Cheer TTS is running.

  Dashboard:    " + address + @"
  OBS overlay:  " + address + @"/overlay

  Keep this window open while you stream. Close it to stop.
");
            openDashboard();
            await Task.Delay(Timeout.Infinite);
            return 0;
        }

        static async Task<bool> IsCheerTts(string address)
        {
            try
            {
                using (var http = new HttpClient { Timeout = TimeSpan.FromSeconds(2) })
                {
                    return Json.Parse(await http.GetStringAsync(address + "/api/ping")).TextAt("app") == "cheer-tts";
                }
            }
            catch (Exception)
            {
                return false;
            }
        }
    }
}

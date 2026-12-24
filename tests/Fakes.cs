// Stand-ins for Twitch, Speaker.bot, OBS, ElevenLabs and the Windows voices.

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web;

namespace CheerTts.Tests
{
    abstract class FakeServer
    {
        readonly HttpListener listener;
        protected readonly string Address; // "127.0.0.1:1234/"

        protected FakeServer()
        {
            for (var attempt = 0; ; attempt++)
            {
                Address = "127.0.0.1:" + FreePort() + "/";
                listener = new HttpListener();
                listener.Prefixes.Add("http://" + Address);
                try
                {
                    listener.Start();
                    break;
                }
                catch (HttpListenerException)
                {
                    if (attempt > 5) throw; // another test may have just taken that port
                }
            }
            Listen().Forget();
        }

        public static int FreePort()
        {
            var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            var port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            return port;
        }

        async Task Listen()
        {
            try
            {
                while (listener.IsListening) Answer(await listener.GetContextAsync()).Forget();
            }
            catch (Exception)
            {
                // It was closed.
            }
        }

        protected abstract Task Answer(HttpListenerContext context);

        public virtual void Close()
        {
            listener.Abort();
        }
    }

    class FakeWebSocket : FakeServer
    {
        readonly List<WebSocket> sockets = new List<WebSocket>();
        public readonly List<string> Received = new List<string>();
        public string Url { get { return "ws://" + Address; } }

        protected virtual void OnOpen() { }
        protected virtual void OnMessage(string text) { }

        protected override async Task Answer(HttpListenerContext context)
        {
            var socket = (await context.AcceptWebSocketAsync(null)).WebSocket;
            sockets.Add(socket);
            OnOpen();
            var buffer = new ArraySegment<byte>(new byte[64 * 1024]);
            try
            {
                while (true)
                {
                    var part = await socket.ReceiveAsync(buffer, CancellationToken.None);
                    if (part.MessageType != WebSocketMessageType.Text) break;
                    var text = Encoding.UTF8.GetString(buffer.Array, 0, part.Count);
                    Received.Add(text);
                    OnMessage(text);
                }
            }
            catch (Exception)
            {
                // The bot hung up.
            }
            sockets.Remove(socket);
        }

        public void Send(string text)
        {
            foreach (var socket in sockets) socket.SendAsync(new ArraySegment<byte>(Encoding.UTF8.GetBytes(text)), WebSocketMessageType.Text, true, CancellationToken.None).Forget();
        }

        protected void HangUp(int reason)
        {
            foreach (var socket in sockets) socket.CloseOutputAsync((WebSocketCloseStatus)reason, "", CancellationToken.None).Forget();
        }

        public void DropAll()
        {
            foreach (var socket in sockets.ToList()) socket.Abort();
        }

        public override void Close()
        {
            DropAll();
            base.Close();
        }
    }

    sealed class FakeTwitch : FakeWebSocket
    {
        protected override void OnMessage(string text)
        {
            if (text.StartsWith("JOIN #") && text != "JOIN #nosuchchannel") Send("@room-id=1 :tmi.twitch.tv ROOMSTATE " + text.Substring(5) + "\r\n");
        }
    }

    /// <summary>The parts of OBS's WebSocket server that the bot uses.</summary>
    sealed class FakeObs : FakeWebSocket
    {
        public readonly List<Dictionary<string, object>> Inputs = new List<Dictionary<string, object>>();
        public readonly List<string> Items = new List<string>();
        public readonly List<KeyValuePair<string, object>> Calls = new List<KeyValuePair<string, object>>();
        public bool DesktopAudio = true;

        /// <summary>What was sent with the first request of this type.</summary>
        public object Call(string type)
        {
            return Calls.First(call => call.Key == type).Value;
        }

        static string Sha256(string text)
        {
            using (var sha = SHA256.Create()) return Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(text)));
        }

        protected override void OnOpen()
        {
            Send(Json.Write(new { op = 0, d = new { rpcVersion = 1, authentication = new { challenge = "challenge", salt = "salt" } } }));
        }

        object Respond(string type, object data)
        {
            switch (type)
            {
                case "GetSceneList": return new { currentProgramSceneName = "Game", scenes = new[] { new { sceneName = "Game" }, new { sceneName = "Starting soon" } } };
                case "GetInputList": return new { inputs = Inputs };
                case "GetSpecialInputs": return new { desktop1 = DesktopAudio ? "Desktop Audio" : null, desktop2 = (string)null };
                case "GetVideoSettings": return new { baseWidth = 2560, baseHeight = 1440 };
                case "CreateInput":
                    Inputs.Add(new Dictionary<string, object> { { "inputName", data.At("inputName") }, { "inputKind", data.At("inputKind") } });
                    Items.Add(data.TextAt("sceneName"));
                    return new { sceneItemId = 7 };
                case "CreateSceneItem":
                    Items.Add(data.TextAt("sceneName"));
                    return new { sceneItemId = 8 };
                case "GetSceneItemId": return Items.Contains(data.TextAt("sceneName")) ? new { sceneItemId = 7 } : null;
                default: return new { };
            }
        }

        protected override void OnMessage(string text)
        {
            var message = Json.Parse(text);
            var d = message.At("d");
            if ((int)message.At("op") == 1)
            {
                if (d.TextAt("authentication") == Sha256(Sha256("obs-testsalt") + "challenge")) Send(Json.Write(new { op = 2, d = new { negotiatedRpcVersion = 1 } }));
                else HangUp(4009);
                return;
            }
            Calls.Add(new KeyValuePair<string, object>(d.TextAt("requestType"), d.At("requestData")));
            var answer = Respond(d.TextAt("requestType"), d.At("requestData"));
            object status = new { result = true, code = 100 };
            if (answer == null) status = new { result = false, code = 600, comment = "Not found" };
            Send(Json.Write(new { op = 7, d = new { requestId = d.At("requestId"), requestStatus = status, responseData = answer } }));
        }
    }

    sealed class FakeElevenLabs : FakeServer
    {
        public readonly List<object> Spoken = new List<object>(); // what was sent, plus "voice"
        public int FailWith; // a status code, or 0 to work
        public int Failed;
        public string Url { get { return "http://" + Address; } }

        static readonly object[] Models =
        {
            new { model_id = "eleven_v4", name = "Eleven v4", can_do_text_to_speech = true },
            new { model_id = "eleven_flash_v2_5", name = "Eleven Flash v2.5", can_do_text_to_speech = true },
            new { model_id = "scribe_v2", name = "Scribe", can_do_text_to_speech = false },
        };

        protected override async Task Answer(HttpListenerContext context)
        {
            var body = await new StreamReader(context.Request.InputStream).ReadToEndAsync();
            var status = 200;
            object answer = new { };
            var path = context.Request.Url.AbsolutePath;
            if (context.Request.Headers["xi-api-key"] != "test-key-1234")
            {
                status = 401;
                answer = new { detail = new { code = "invalid_api_key", message = "Invalid API key" } };
            }
            else if (path == "/v2/voices")
            {
                if (HttpUtility.ParseQueryString(context.Request.Url.Query)["next_page_token"] == null)
                {
                    answer = new { voices = new[] { new { voice_id = "stock1", name = "Rachel", category = "premade" } }, has_more = true, next_page_token = "p2" };
                }
                else
                {
                    answer = new { voices = new[] { new { voice_id = "clone1", name = "My Clone", category = "cloned" } }, has_more = false, next_page_token = (string)null };
                }
            }
            else if (path == "/v1/models") answer = Models;
            else if (path == "/v1/user/subscription") answer = new { character_count = 1500, character_limit = 10000 };
            else if (path.StartsWith("/v1/text-to-speech/"))
            {
                if (FailWith == 0)
                {
                    var request = (Dictionary<string, object>)Json.Parse(body);
                    request["voice"] = path.Split('/').Last();
                    Spoken.Add(request);
                    answer = null;
                }
                else
                {
                    Failed++;
                    status = FailWith;
                    answer = new { detail = new { code = "insufficient_credits" } };
                }
            }
            else status = 404;
            var bytes = Encoding.UTF8.GetBytes(answer == null ? "fake mp3" : Json.Write(answer));
            context.Response.StatusCode = status;
            context.Response.OutputStream.Write(bytes, 0, bytes.Length);
            context.Response.Close();
        }
    }

    sealed class Said
    {
        public string Voice, Text;
        public double Rate, Pitch;
    }

    sealed class FakeWindows : WindowsVoices
    {
        public readonly List<Said> Spoken = new List<Said>();
        public bool Broken;
        public int SlowMs;

        public FakeWindows()
        {
            Fonts.Add("Arial");
        }

        public override void Start()
        {
            SetVoices(new[] { "modern:Microsoft David", "modern:Microsoft Zira" });
        }

        public override async Task<byte[]> Speak(string voiceId, string text, double rate, double pitch)
        {
            if (Broken) throw new Exception("The Windows voices aren't available.");
            Spoken.Add(new Said { Voice = voiceId, Text = text, Rate = rate, Pitch = pitch });
            await Task.Delay(SlowMs);
            return Encoding.ASCII.GetBytes("RIFF fake wav");
        }
    }
}

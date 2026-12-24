// Adds the alert to OBS and keeps it fresh, using the WebSocket server built into OBS 28 and newer.

using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

namespace CheerTts
{
    sealed class ObsScenes
    {
        public List<string> Scenes = new List<string>();
        public string CurrentScene = "";
        public bool Added;
    }

    sealed class Obs
    {
        public const string SourceName = "Cheer TTS";
        const int RetryMs = 5000;
        const int RequestTimeoutMs = 8000;
        const int WrongPassword = 4009;

        readonly Dictionary<string, TaskCompletionSource<object>> waiting = new Dictionary<string, TaskCompletionSource<object>>();
        string url, password;
        Socket socket;
        Countdown retry;
        bool ready;

        public event Action<string, string> StatusChanged = delegate { }; // state, error
        public event Action Connected = delegate { };

        public void Connect(string newUrl, string newPassword)
        {
            Disconnect();
            url = newUrl;
            password = newPassword;
            Open();
        }

        public void Disconnect()
        {
            retry.Cancel();
            Drop();
            StatusChanged("off", "");
        }

        void Drop()
        {
            if (socket != null) socket.Close();
            socket = null;
            ready = false;
            var unanswered = waiting.Values.ToList();
            waiting.Clear();
            foreach (var request in unanswered) request.TrySetException(new Exception("Lost the connection to OBS."));
        }

        void Open()
        {
            StatusChanged("connecting", "");
            try
            {
                socket = Socket.Open(url, opening =>
                {
                    opening.Received += text => Receive(Json.Parse(text));
                    opening.Lost += Lost;
                });
            }
            catch (UriFormatException)
            {
                StatusChanged("error", "That OBS address isn't valid.");
            }
        }

        void Lost(int reason)
        {
            Drop();
            if (reason == WrongPassword)
            {
                StatusChanged("error", "OBS didn't accept that password. In OBS, open Tools > WebSocket Server Settings > Show Connect Info and copy it again.");
                return;
            }
            StatusChanged("connecting", "Can't reach OBS. Open it, then turn on Tools > WebSocket Server Settings > Enable WebSocket server.");
            retry = new Countdown(RetryMs, Open);
        }

        static string Sha256(string text)
        {
            using (var sha = SHA256.Create()) return Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(text)));
        }

        void Receive(object message)
        {
            var data = message.At("d");
            switch ((int)(message.NumberAt("op") ?? -1))
            {
                case 0:
                    var hello = new Dictionary<string, object> { { "rpcVersion", 1 }, { "eventSubscriptions", 0 } };
                    var login = data.At("authentication");
                    if (login != null) hello["authentication"] = Sha256(Sha256(password + login.TextAt("salt")) + login.TextAt("challenge"));
                    socket.Send(Json.Write(new { op = 1, d = hello }));
                    break;
                case 2:
                    ready = true;
                    StatusChanged("connected", "");
                    Connected();
                    break;
                case 7:
                    TaskCompletionSource<object> request;
                    var id = data.TextAt("requestId") ?? "";
                    if (!waiting.TryGetValue(id, out request)) break;
                    waiting.Remove(id);
                    var status = data.At("requestStatus");
                    if (status.FlagAt("result")) request.TrySetResult(data.At("responseData"));
                    else request.TrySetException(new Exception("OBS said: " + (status.TextAt("comment") ?? "error " + status.At("code"))));
                    break;
            }
        }

        async Task<object> Request(string type, object data = null)
        {
            if (!ready) throw new Exception("OBS isn't connected.");
            var id = Guid.NewGuid().ToString();
            var answer = new TaskCompletionSource<object>();
            waiting[id] = answer;
            socket.Send(Json.Write(new { op = 6, d = new { requestType = type, requestId = id, requestData = data ?? new Dictionary<string, object>() } }));
            var tooLong = new Countdown(RequestTimeoutMs, () =>
            {
                waiting.Remove(id);
                answer.TrySetException(new Exception("OBS took too long to answer."));
            });
            try
            {
                return await answer.Task;
            }
            finally
            {
                tooLong.Stop();
            }
        }

        async Task<object> FindSource()
        {
            var list = await Request("GetInputList");
            return list.ListAt("inputs").FirstOrDefault(input => input.TextAt("inputName") == SourceName);
        }

        public async Task<ObsScenes> Look()
        {
            var list = await Request("GetSceneList");
            var source = await FindSource();
            return new ObsScenes
            {
                Scenes = list.ListAt("scenes").Select(scene => scene.TextAt("sceneName")).Reverse().ToList(), // OBS lists them bottom to top
                CurrentScene = list.TextAt("currentProgramSceneName") ?? "",
                Added = source != null,
            };
        }

        /// <summary>Adds the alert to a scene. Safe to repeat: it reuses the source and leaves its position alone.</summary>
        /// <param name="file">The page to load. If it's "", OBS loads <paramref name="address"/> instead.</param>
        public async Task Install(string scene, string address, string file)
        {
            var special = await Request("GetSpecialInputs");
            var video = await Request("GetVideoSettings");
            var existing = await FindSource();
            if (existing != null && existing.TextAt("inputKind") != "browser_source")
            {
                throw new Exception("OBS already has something else called \"" + SourceName + "\". Rename it and try again.");
            }
            // With desktop audio in OBS, plain playback is heard by both the streamer and the stream.
            // Without it, OBS has to take the sound itself and play it back to the streamer.
            var throughObs = string.IsNullOrEmpty(special.TextAt("desktop1")) && string.IsNullOrEmpty(special.TextAt("desktop2"));
            var settings = new Dictionary<string, object> { { "width", 1920 }, { "height", 1080 }, { "shutdown", false }, { "reroute_audio", throughObs } };
            // The file waits for the bot to start, where a plain address would show an error page until refreshed.
            settings["is_local_file"] = !string.IsNullOrEmpty(file);
            if (string.IsNullOrEmpty(file)) settings["url"] = address;
            else settings["local_file"] = file.Replace('\\', '/');

            var isNew = true;
            if (existing == null)
            {
                await Request("CreateInput", new { sceneName = scene, inputName = SourceName, inputKind = "browser_source", inputSettings = settings, sceneItemEnabled = true });
            }
            else
            {
                await Request("SetInputSettings", new { inputName = SourceName, inputSettings = settings });
                isNew = !await IsInScene(scene);
                if (isNew) await Request("CreateSceneItem", new { sceneName = scene, sourceName = SourceName });
            }
            if (isNew)
            {
                var item = await Request("GetSceneItemId", new { sceneName = scene, sourceName = SourceName });
                await Request("SetSceneItemTransform", new
                {
                    sceneName = scene,
                    sceneItemId = item.At("sceneItemId"),
                    sceneItemTransform = new
                    {
                        positionX = 0, positionY = 0, alignment = 5, boundsAlignment = 0,
                        boundsType = "OBS_BOUNDS_SCALE_INNER", boundsWidth = video.At("baseWidth"), boundsHeight = video.At("baseHeight"),
                    },
                });
            }
            if (throughObs) await Request("SetInputAudioMonitorType", new { inputName = SourceName, monitorType = "OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT" });
        }

        async Task<bool> IsInScene(string scene)
        {
            try
            {
                return await Request("GetSceneItemId", new { sceneName = scene, sourceName = SourceName }) != null;
            }
            catch (Exception)
            {
                return false; // OBS answers with an error when it isn't there
            }
        }

        /// <summary>If OBS opened before the bot, its page failed to load. This loads it again.</summary>
        public async Task Refresh()
        {
            if (await FindSource() != null) await Request("PressInputPropertiesButton", new { inputName = SourceName, propertyName = "refreshnocache" });
        }
    }
}

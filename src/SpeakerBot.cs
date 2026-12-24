// Speaker.bot client (https://speaker.bot/api/websocket).
// Speaker.bot makes and plays the sound itself; we only tell it what to say.

using System;
using System.Collections.Generic;

namespace CheerTts
{
    sealed class SpeakerBot
    {
        const int RetryMs = 5000;

        Socket socket;
        Countdown retry;

        public event Action<string, string> StatusChanged = delegate { }; // state, error

        public bool Connected { get { return socket != null && socket.IsOpen; } }

        public void Connect(string url)
        {
            Disconnect();
            Open(url);
        }

        public void Disconnect()
        {
            retry.Cancel();
            if (socket != null) socket.Close();
            socket = null;
            StatusChanged("off", "");
        }

        void Open(string url)
        {
            try
            {
                socket = Socket.Open(url, opening =>
                {
                    opening.Opened += () => StatusChanged("connected", "");
                    opening.Lost += _ =>
                    {
                        socket = null;
                        StatusChanged("connecting", "Can't reach Speaker.bot. In Speaker.bot, open Settings > WebSocket Server and click Start Server.");
                        retry = new Countdown(RetryMs, () => Open(url));
                    };
                });
            }
            catch (UriFormatException)
            {
                StatusChanged("error", "That Speaker.bot address isn't valid.");
            }
        }

        void Send(Dictionary<string, object> request)
        {
            if (!Connected) return;
            request["id"] = Guid.NewGuid().ToString();
            socket.Send(Json.Write(request));
        }

        public void Speak(string voice, string message)
        {
            Send(new Dictionary<string, object> { { "request", "Speak" }, { "voice", voice }, { "message", message }, { "badWordFilter", true } });
        }

        public void Stop()
        {
            Send(new Dictionary<string, object> { { "request", "Stop" } });
        }
    }
}

// A WebSocket connection that sends and receives text. Used for Twitch, Speaker.bot and OBS.

using System;
using System.IO;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace CheerTts
{
    sealed class Socket
    {
        readonly ClientWebSocket socket = new ClientWebSocket();
        readonly CancellationTokenSource stop = new CancellationTokenSource();
        Task lastSend = Task.FromResult(true);
        bool closed;

        public event Action Opened = delegate { };
        public event Action<string> Received = delegate { };
        /// <summary>Gives the reason code, or 0 if there wasn't one. Never happens after Close().</summary>
        public event Action<int> Lost = delegate { };

        public bool IsOpen { get { return !closed && socket.State == WebSocketState.Open; } }

        /// <summary>Throws UriFormatException if the address is no good.</summary>
        public static Socket Open(string address, Action<Socket> setUp)
        {
            var uri = new Uri(address);
            var opened = new Socket();
            setUp(opened);
            opened.Run(uri).Forget();
            return opened;
        }

        async Task Run(Uri address)
        {
            var reason = 0;
            try
            {
                using (var tooLong = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
                {
                    tooLong.CancelAfter(15000);
                    await socket.ConnectAsync(address, tooLong.Token);
                }
                if (!closed) Opened();
                var buffer = new ArraySegment<byte>(new byte[16 * 1024]);
                var message = new MemoryStream();
                while (!closed)
                {
                    var part = await socket.ReceiveAsync(buffer, stop.Token);
                    if (part.MessageType == WebSocketMessageType.Close)
                    {
                        reason = (int)(part.CloseStatus ?? 0);
                        break;
                    }
                    message.Write(buffer.Array, 0, part.Count);
                    if (!part.EndOfMessage) continue;
                    var text = Encoding.UTF8.GetString(message.ToArray());
                    message.SetLength(0);
                    if (!closed) Received(text);
                }
            }
            catch (Exception)
            {
                // Whatever went wrong, the connection is gone.
                if (socket.CloseStatus != null) reason = (int)socket.CloseStatus;
            }
            if (closed) return;
            Close();
            Lost(reason);
        }

        public void Send(string text)
        {
            lastSend = SendAfter(lastSend, text); // only one can be sent at a time
        }

        async Task SendAfter(Task before, string text)
        {
            await before;
            try
            {
                if (IsOpen) await socket.SendAsync(new ArraySegment<byte>(Encoding.UTF8.GetBytes(text)), WebSocketMessageType.Text, true, stop.Token);
            }
            catch (Exception)
            {
                // Run notices that the connection is gone.
            }
        }

        public void Close()
        {
            if (closed) return;
            closed = true;
            stop.Cancel();
            socket.Abort();
        }
    }
}

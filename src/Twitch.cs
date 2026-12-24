// Reads a Twitch channel's public chat. Uses Twitch's anonymous read-only login,
// so there is no account, token or developer app to set up.

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;

namespace CheerTts
{
    sealed class ChatMessage
    {
        public string Id = "", Login = "", Name = "", Text = "", Emotes = "";
        public int Bits;
        public bool FromOtherChannel; // in a Shared Chat, cheers sent to the other streamers show up here too
    }

    sealed class IrcLine
    {
        public readonly Dictionary<string, string> Tags = new Dictionary<string, string>();
        public string Prefix = "", Command = "";
        public List<string> Params = new List<string>();

        public string Tag(string name)
        {
            string value;
            return Tags.TryGetValue(name, out value) ? value : "";
        }

        public string Param(int index)
        {
            return index < Params.Count ? Params[index] : "";
        }
    }

    sealed class Twitch
    {
        const string DefaultUrl = "wss://irc-ws.chat.twitch.tv:443";
        const int SilenceLimitMs = 7 * 60000; // Twitch pings about every 5 minutes

        readonly string url;
        readonly double joinTimeoutMs;
        readonly Random random = new Random();
        Socket socket;
        string channel = "";
        int retries;
        Countdown retry, join, silence;

        public event Action<string, string> StatusChanged = delegate { }; // state, error
        public event Action<ChatMessage> Message = delegate { };
        public event Action<string> UserCleared = delegate { };
        public event Action ChatCleared = delegate { };
        public event Action<string> MessageDeleted = delegate { };

        public Twitch(string url = null, double joinTimeoutMs = 10000)
        {
            this.url = string.IsNullOrEmpty(url) ? DefaultUrl : url;
            this.joinTimeoutMs = joinTimeoutMs;
        }

        /// <summary>Accepts "Name", "@name", "#name" or a full twitch.tv link. Returns "" if it isn't a channel name.</summary>
        public static string NormalizeChannel(string input)
        {
            var name = Regex.Replace(Words.OneSpace(input ?? "").Trim(), @"^(?:https?://)?(?:www\.|m\.)?twitch\.tv/", "", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
            name = Regex.Replace(name, "^[@#]", "").Split('/', '?', '#')[0].ToLowerInvariant();
            return Regex.IsMatch(name, @"^[a-z0-9_]{2,25}\z") ? name : "";
        }

        static string Unescape(string value)
        {
            return Regex.Replace(value, @"\\([:s\\rn])", match =>
            {
                switch (match.Groups[1].Value)
                {
                    case ":": return ";";
                    case "s": return " ";
                    case "r": return "\r";
                    case "n": return "\n";
                    default: return "\\";
                }
            });
        }

        /// <summary>Cuts off everything up to the first space, and returns it.</summary>
        static string TakeWord(ref string rest)
        {
            var space = rest.IndexOf(' ');
            var word = space < 0 ? rest : rest.Substring(0, space);
            rest = space < 0 ? "" : rest.Substring(space + 1);
            return word;
        }

        public static IrcLine ParseLine(string rest)
        {
            var line = new IrcLine();
            if (rest.StartsWith("@", StringComparison.Ordinal))
            {
                foreach (var pair in TakeWord(ref rest).Substring(1).Split(';'))
                {
                    var equals = pair.IndexOf('=');
                    line.Tags[equals < 0 ? pair : pair.Substring(0, equals)] = equals < 0 ? "" : Unescape(pair.Substring(equals + 1));
                }
            }
            if (rest.StartsWith(":", StringComparison.Ordinal)) line.Prefix = TakeWord(ref rest).Substring(1);
            var last = rest.IndexOf(" :", StringComparison.Ordinal);
            line.Params = (last < 0 ? rest : rest.Substring(0, last)).Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries).ToList();
            if (last >= 0) line.Params.Add(rest.Substring(last + 2));
            line.Command = line.Param(0);
            line.Params = line.Params.Skip(1).ToList();
            return line;
        }

        public static ChatMessage ToMessage(IrcLine line)
        {
            var text = line.Param(1);
            var action = Regex.Match(text, "^\u0001ACTION (.*?)\u0001?\\z", RegexOptions.Singleline);
            if (action.Success) text = action.Groups[1].Value;
            var emotes = line.Tag("emotes");
            var mention = line.Tag("reply-parent-msg-id") == "" ? null : Regex.Match(text, @"^@\S+\s+");
            if (mention != null && mention.Success)
            {
                // Replies start with "@name "; drop it and move the emote positions to match.
                var shift = Words.Characters(mention.Value).Count;
                text = text.Substring(mention.Length);
                emotes = Regex.Replace(emotes, "([0-9]{1,6})-([0-9]{1,6})", range => (int.Parse(range.Groups[1].Value) - shift) + "-" + (int.Parse(range.Groups[2].Value) - shift));
            }
            var login = line.Prefix.Split('!')[0].ToLowerInvariant();
            var name = line.Tag("display-name").Trim();
            int bits;
            int.TryParse(line.Tag("bits"), out bits);
            return new ChatMessage
            {
                Id = line.Tag("id"),
                Login = login,
                Name = name == "" ? login : name,
                Text = text,
                Emotes = emotes,
                Bits = bits,
                FromOtherChannel = line.Tag("source-room-id") != "" && line.Tag("source-room-id") != line.Tag("room-id"),
            };
        }

        public void Connect(string newChannel)
        {
            Disconnect();
            channel = newChannel;
            retries = 0;
            if (channel != "") Open();
        }

        public void Disconnect()
        {
            retry.Cancel();
            channel = "";
            Drop();
            StatusChanged("off", "");
        }

        void Drop()
        {
            join.Cancel();
            silence.Cancel();
            if (socket != null) socket.Close();
            socket = null;
        }

        void Open()
        {
            StatusChanged("connecting", "");
            socket = Socket.Open(url, opening =>
            {
                opening.Opened += () =>
                {
                    opening.Send("CAP REQ :twitch.tv/tags twitch.tv/commands");
                    opening.Send("NICK justinfan" + random.Next(10000, 90000));
                    opening.Send("JOIN #" + channel);
                    // Twitch silently ignores a JOIN for a channel that doesn't exist.
                    join = new Countdown(joinTimeoutMs, () =>
                    {
                        Drop();
                        StatusChanged("error", "Couldn't find a Twitch channel called \"" + channel + "\". Check the spelling.");
                    });
                    WatchSilence();
                };
                opening.Received += text =>
                {
                    WatchSilence();
                    foreach (var line in text.Split(new[] { "\r\n" }, StringSplitOptions.RemoveEmptyEntries)) Handle(ParseLine(line));
                };
                opening.Lost += _ => Reconnect();
            });
        }

        void WatchSilence()
        {
            silence.Cancel();
            silence = new Countdown(SilenceLimitMs, Reconnect);
        }

        void Reconnect()
        {
            Drop();
            var wait = Math.Min(30000, 1000 * Math.Pow(2, retries++));
            StatusChanged("connecting", "Lost the connection to Twitch. Reconnecting.");
            retry.Cancel();
            retry = new Countdown(wait, Open);
        }

        void Handle(IrcLine line)
        {
            switch (line.Command)
            {
                case "PING":
                    if (socket != null) socket.Send("PONG :" + (line.Params.Count > 0 ? line.Params[0] : "tmi.twitch.tv"));
                    break;
                case "RECONNECT":
                    Reconnect();
                    break;
                case "ROOMSTATE":
                    join.Cancel();
                    retries = 0;
                    StatusChanged("connected", "");
                    break;
                case "NOTICE":
                    if (line.Tag("msg-id") != "msg_channel_suspended") break;
                    Drop();
                    StatusChanged("error", "That Twitch channel is suspended or no longer exists.");
                    break;
                case "PRIVMSG":
                    Message(ToMessage(line));
                    break;
                case "CLEARCHAT":
                    if (line.Param(1) != "") UserCleared(line.Param(1).ToLowerInvariant());
                    else ChatCleared();
                    break;
                case "CLEARMSG":
                    MessageDeleted(line.Tag("target-msg-id"));
                    break;
            }
        }
    }
}

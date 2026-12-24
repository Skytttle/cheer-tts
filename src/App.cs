// Ties cheers, voices, OBS and the web pages together. This file has what the pages see;
// App.Cheers.cs reads the cheers, App.Voices.cs looks after voices and App.Actions.cs answers the dashboard's buttons.

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace CheerTts
{
    /// <summary>An error whose message is meant for the person using the dashboard.</summary>
    sealed class UserError : Exception
    {
        public UserError(string message) : base(message) { }
    }

    class Status
    {
        public string State = "off", Error = "";
    }

    sealed class WindowsStatus : Status
    {
        public List<FoundVoice> Voices = new List<FoundVoice>();
    }

    sealed class ElevenLabsStatus : Status
    {
        public List<FoundVoice> Voices = new List<FoundVoice>();
        public List<SpeechModel> Models = ElevenLabs.KnownModels;
        public Credits Credits;
    }

    sealed class ObsStatus : Status
    {
        public List<string> Scenes = new List<string>();
        public string CurrentScene = "";
        public bool Added;
    }

    sealed class Statuses
    {
        public Status Twitch = new Status(), Speakerbot = new Status();
        public ElevenLabsStatus Elevenlabs = new ElevenLabsStatus();
        public WindowsStatus Windows = new WindowsStatus();
        public ObsStatus Obs = new ObsStatus();
    }

    sealed class LogEntry
    {
        public string Id = Guid.NewGuid().ToString(), Text, Kind;
        public long At;
        public int Times = 1;
    }

    /// <summary>An open dashboard or OBS overlay.</summary>
    sealed class Page
    {
        public string Id, Role;
        public bool Ready; // it's allowed to make sound
        public Action<string, object> Send; // event, data
    }

    sealed class AppOptions
    {
        public string DataFolder, ElevenLabsUrl, TwitchUrl, OverlayFile = "";
        public double TwitchJoinTimeoutMs = 10000;
        public int Port;
        public WindowsVoices Windows = new WindowsVoices();
    }

    sealed partial class App
    {
        const int MaxLog = 60;

        readonly SettingsFile file;
        readonly string overlayFile;
        readonly int port;
        readonly List<Page> pages = new List<Page>(); // the newest is last
        readonly List<LogEntry> log = new List<LogEntry>(); // newest first
        Countdown publishing;
        bool stopped, paused, muted;

        public readonly string FileFolder;
        public readonly Statuses Statuses = new Statuses();
        public string PageVersion = ""; // set by the web server

        public Settings Settings { get { return file.Values; } }

        public App(AppOptions options)
        {
            port = options.Port;
            overlayFile = options.OverlayFile;
            FileFolder = Path.Combine(options.DataFolder, "files");
            Directory.CreateDirectory(FileFolder);
            file = new SettingsFile(options.DataFolder);
            elevenLabs = new ElevenLabs(options.ElevenLabsUrl);
            twitch = new Twitch(options.TwitchUrl, options.TwitchJoinTimeoutMs);
            windows = options.Windows;

            twitch.StatusChanged += (state, error) => SetStatus(Statuses.Twitch, state, error);
            twitch.Message += HandleChat;
            twitch.MessageDeleted += id => ForgetCheers(cheer => id != "" && cheer.MessageId == id);
            twitch.ChatCleared += () => ForgetCheers(cheer => cheer.MessageId != "");
            twitch.UserCleared += login => ForgetCheers(cheer => cheer.Login == login);
            speakerBot.StatusChanged += (state, error) =>
            {
                SetStatus(Statuses.Speakerbot, state, error);
                Pump();
            };
            windows.StatusChanged += (state, error) =>
            {
                Statuses.Windows.Voices = windows.Voices;
                SetStatus(Statuses.Windows, state, error);
            };
            obs.StatusChanged += (state, error) => SetStatus(Statuses.Obs, state, error);
            obs.Connected += () => ObsConnected().Forget();
            AddActions();
        }

        public void Start()
        {
            windows.Start();
            if (Settings.Channel != "") twitch.Connect(Settings.Channel);
            if (Settings.Obs.Enabled) obs.Connect(Settings.Obs.Url, Settings.Obs.Password);
            ConnectSpeakerBot();
            RefreshElevenLabs(false).Forget();
        }

        public void Stop()
        {
            stopped = true;
            foreach (var countdown in new[] { creditsCheck, nextCheer, obsCheck, publishing, current == null ? null : current.Timer }) countdown.Cancel();
            current = null;
            queue.Clear();
            twitch.Disconnect();
            speakerBot.Disconnect();
            obs.Disconnect();
        }

        public void AddPage(Page page)
        {
            var before = pages.FindIndex(open => open.Id == page.Id);
            if (before < 0) pages.Add(page);
            else pages[before] = page;
            page.Send("state", State());
            Publish();
        }

        public void RemovePage(Page page)
        {
            if (!pages.Remove(page)) return; // it already connected again
            if (current != null && current.PlayerId == page.Id) Finish(current);
            Publish();
        }

        public void SetPageReady(string id, bool ready)
        {
            var page = pages.Find(open => open.Id == id);
            if (page == null) return;
            page.Ready = ready;
            Publish();
            Pump();
        }

        void Broadcast(string name, object data)
        {
            foreach (var page in pages.ToList()) page.Send(name, data);
        }

        /// <summary>Tells the pages what changed. Changes close together are sent as one.</summary>
        void Publish()
        {
            if (publishing != null || stopped) return;
            publishing = new Countdown(40, () =>
            {
                publishing = null;
                Broadcast("state", State());
            });
        }

        static object Brief(Cheer cheer)
        {
            return cheer == null ? null : new { cheer.Id, cheer.Name, cheer.Bits, cheer.Text, cheer.Note };
        }

        public object State()
        {
            var key = Settings.Elevenlabs.ApiKey;
            return new
            {
                PageVersion,
                Settings = new
                {
                    Settings.Channel, Settings.Speakerbot, Settings.Audio, Settings.Cheers, Settings.Filters, Settings.Look,
                    // Keys and passwords never leave the bot, so showing the dashboard on stream can't leak them.
                    Elevenlabs = new { Settings.Elevenlabs.Model, HasKey = key != "", KeyHint = key.Substring(Math.Max(0, key.Length - 4)) },
                    Obs = new { Settings.Obs.Url, Settings.Obs.Enabled, HasPassword = Settings.Obs.Password != "" },
                },
                Settings.Voices,
                Status = Statuses,
                windows.Fonts,
                Queue = queue.Select(Brief),
                Current = Brief(current),
                Recent = recent.Select(Brief),
                Paused = paused,
                Muted = muted,
                Waiting = !paused && current == null && queue.Count > 0 && NeedsPage(queue[0]),
                OverlayOpen = OverlayOpen(),
                Log = log,
                Styles = Style.All.Select(style => new { style.Id, style.Label }),
                SettingsFile.MaxVoices,
                OverlayUrl = "http://127.0.0.1:" + port + "/overlay",
                OverlayFile = overlayFile,
            };
        }

        bool OverlayOpen()
        {
            return pages.Any(page => page.Role == "overlay");
        }

        void Note(string text, string kind = "info")
        {
            var now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
            if (log.Count > 0 && log[0].Text == text)
            {
                log[0].At = now;
                log[0].Times++;
            }
            else
            {
                log.Insert(0, new LogEntry { Text = text, Kind = kind, At = now });
                if (log.Count > MaxLog) log.RemoveAt(MaxLog);
            }
            if (kind == "error") Console.Error.WriteLine(text);
            Publish();
        }

        void SetStatus(Status status, string state, string error)
        {
            if (error != "" && error != status.Error) Note(error, "error");
            status.State = state;
            status.Error = error;
            Publish();
        }
    }
}

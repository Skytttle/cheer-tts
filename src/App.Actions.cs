// What the dashboard's buttons do.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace CheerTts
{
    sealed partial class App
    {
        readonly Dictionary<string, Func<object, Task>> actions = new Dictionary<string, Func<object, Task>>();

        /// <summary>False if there's no action called that.</summary>
        public async Task<bool> Act(string type, object request)
        {
            Func<object, Task> action;
            if (!actions.TryGetValue(type ?? "", out action)) return false;
            await action(request);
            return true;
        }

        void On(string type, Action<object> action)
        {
            actions[type] = request =>
            {
                action(request);
                return Task.FromResult(true);
            };
        }

        void AddActions()
        {
            On("updateVoice", request => UpdateVoice(VoiceIn(request), request.At("patch") as IDictionary<string, object> ?? new Dictionary<string, object>()));
            On("addVoice", _ => AddVoice());
            On("removeVoice", request => RemoveVoice(VoiceIn(request)));
            On("testVoice", request =>
            {
                var voice = VoiceIn(request);
                Enqueue(new Cheer { Name = voice.Name, Title = voice.Name, Text = "Thanks for the bits! This is my voice.", Plain = true, VoiceId = voice.Id });
            });

            On("testCheer", TestCheer);
            On("replay", request =>
            {
                var cheer = recent.Find(item => item.Id == request.TextAt("id"));
                if (cheer == null) throw new UserError("That cheer is no longer available.");
                cheer.Note = "";
                Enqueue(cheer);
            });
            On("editCheer", EditCheer);
            On("removeCheer", request => DropWhere(cheer => cheer.Id == request.TextAt("id")));
            On("skip", _ => CutOff());
            On("clearQueue", _ => DropWhere(cheer => true));
            On("setPaused", request =>
            {
                paused = request.FlagAt("paused");
                Publish();
                Pump();
            });
            On("setMuted", request =>
            {
                muted = request.FlagAt("muted");
                if (muted && current != null && IsUsingSpeakerBot(current)) speakerBot.Stop();
                Publish();
            });

            On("updateSettings", request => UpdateSettings(request.At("patch") as IDictionary<string, object> ?? new Dictionary<string, object>()));
            On("resetLook", _ =>
            {
                file.ResetLook();
                Publish();
            });
            On("removeFile", RemoveFile);
            actions["refreshVoices"] = _ => RefreshElevenLabs(false);

            On("connectObs", request =>
            {
                var url = request.TextAt("url");
                if (!string.IsNullOrEmpty(url) && file.Update(Settings.Obs, new Dictionary<string, object> { { "url", url } }).Count > 0) throw new UserError("The OBS address should start with ws://");
                var password = request.TextAt("password");
                if (!string.IsNullOrEmpty(password)) file.Update(Settings.Obs, new Dictionary<string, object> { { "password", password } });
                Settings.Obs.Enabled = true;
                file.Save();
                obs.Connect(Settings.Obs.Url, Settings.Obs.Password);
            });
            On("disconnectObs", _ =>
            {
                Settings.Obs.Enabled = false;
                Settings.Obs.Password = "";
                file.Save();
                obs.Disconnect();
            });
            actions["addToObs"] = async request =>
            {
                try
                {
                    await obs.Install(request.TextAt("scene"), "http://127.0.0.1:" + port + "/overlay", overlayFile);
                    await LookAtObs();
                }
                catch (Exception error)
                {
                    throw new UserError(error.Message);
                }
            };
            On("showOverlayFile", _ =>
            {
                if (overlayFile == "") throw new UserError("Open the bot folder and look for obs-overlay.html.");
                Process.Start("explorer.exe", "/select,\"" + overlayFile + "\"");
            });
        }

        // ---------------------------------------------------------------- voices

        VoiceSettings FindVoice(double? id)
        {
            var voice = Settings.Voices.Find(item => item.Id == id);
            if (voice == null) throw new UserError("That voice doesn't exist any more.");
            return voice;
        }

        VoiceSettings VoiceIn(object request)
        {
            return FindVoice(request.NumberAt("voiceId"));
        }

        /// <summary>Everything in <paramref name="patch"/> but the named ones.</summary>
        static Dictionary<string, object> Without(IDictionary<string, object> patch, params string[] names)
        {
            return patch.Where(change => !names.Contains(change.Key)).ToDictionary(change => change.Key, change => change.Value);
        }

        void UpdateVoice(VoiceSettings voice, IDictionary<string, object> patch)
        {
            var name = patch.ContainsKey("name") ? CleanName(patch["name"]) : voice.Name;
            if (name == null) throw new UserError("Type a name for this voice.");
            if (IsNameTaken(name, voice)) throw new UserError("Another voice is already called " + name + ".");
            foreach (var phrase in new PhraseListRule().Clean(patch.At("phrases")) as List<string> ?? new List<string>())
            {
                var owner = PhraseOwner(phrase, voice);
                if (owner != null) throw new UserError("[" + phrase + "] already switches to " + owner.Name + ". Each key word can only have one voice.");
            }
            if (name != voice.Name) Rename(voice, name);
            file.Update(voice, Without(patch, "name", "image")); // images only change through an upload or removeFile
            if (patch.Keys.Any("name voice phrases minBits style speed pitch".Split(' ').Contains)) RemakeQueue();
            Publish();
        }

        void AddVoice()
        {
            var voices = Settings.Voices;
            if (voices.Count >= SettingsFile.MaxVoices) throw new UserError("You can have up to " + SettingsFile.MaxVoices + " voices.");
            var id = 1;
            while (voices.Any(other => other.Id == id)) id++;
            var voice = new VoiceSettings(id);
            while (IsNameTaken(voice.Name, voice)) voice.Name += "2";
            voice.Phrases.RemoveAll(phrase => PhraseOwner(phrase, voice) != null);
            // Offer a voice nobody is using yet, when there is one.
            var offers = Statuses.Elevenlabs.Voices.Select(found => new { provider = "elevenlabs", found })
                .Concat(FromNames(Settings.Speakerbot.Aliases).Select(found => new { provider = "speakerbot", found }))
                .Concat(windows.Voices.Skip(1).Select(found => new { provider = "windows", found })); // the first is the default, which "" already means
            var offer = offers.FirstOrDefault(option => voices.All(other => other.Voice.Id != option.found.Id));
            if (offer != null) GiveVoice(voice, offer.provider, offer.found);
            voices.Add(voice);
            file.Save();
            Publish();
        }

        void RemoveVoice(VoiceSettings voice)
        {
            if (Settings.Voices.Count <= 1) throw new UserError("You need at least one voice.");
            Settings.Voices.Remove(voice);
            if (Settings.Cheers.VoiceId == voice.Id) Settings.Cheers.VoiceId = Settings.Voices[0].Id;
            DeleteFile(voice.Image);
            file.Save();
            RemakeQueue();
            Publish();
        }

        // ---------------------------------------------------------------- cheers

        void TestCheer(object request)
        {
            var name = (request.TextAt("name") ?? "").Trim();
            var login = Twitch.NormalizeChannel(name);
            if (login == "") throw new UserError("Enter a Twitch-style username, like test_viewer.");
            var bits = request.NumberAt("bits") ?? 0;
            if (!(bits >= 1 && bits <= 1000000)) throw new UserError("Enter how many bits to cheer, 1 or more.");
            var text = request.TextAt("text") ?? "";
            HandleChat(new ChatMessage
            {
                Id = Guid.NewGuid().ToString(),
                Login = login,
                Name = Regex.Replace(name, "^@", ""),
                Text = "Cheer" + (int)bits + " " + text.Substring(0, Math.Min(500, text.Length)),
                Bits = (int)bits,
            });
        }

        void EditCheer(object request)
        {
            var cheer = queue.Find(item => item.Id == request.TextAt("id"));
            if (cheer == null) throw new UserError("That cheer isn't waiting any more.");
            var text = (request.TextAt("text") ?? "").Trim();
            if (text == "") throw new UserError("Type a message, or remove the cheer instead.");
            cheer.Text = text.Substring(0, Math.Min(500, text.Length));
            ForgetSound(cheer);
            if (current != null && queue[0] == cheer) Prepare(cheer);
            Publish();
        }

        // ---------------------------------------------------------------- settings

        void UpdateSettings(IDictionary<string, object> patch)
        {
            var channel = patch.TextAt("channel") ?? "";
            if (channel.Trim() != "" && Twitch.NormalizeChannel(channel) == "") throw new UserError("That doesn't look like a Twitch channel name.");
            var speakerBotUrl = patch.At("speakerbot").At("url");
            if (speakerBotUrl != null && new SocketAddressRule().Clean(speakerBotUrl) == null) throw new UserError("The Speaker.bot address should start with ws://");
            var spoken = patch.At("cheers").At("spoken");
            if (spoken != null && new SpokenRule().Clean(spoken) == null) throw new UserError("Keep {message} in there, or the cheer itself would never be read.");

            var allowed = Without(patch, "obs");
            var look = patch.At("look") as IDictionary<string, object>;
            if (look != null) allowed["look"] = Without(look, "image", "soundFile", "soundMs"); // these only change through uploads

            Func<string> voiceSettings = () => Json.Write(new { Settings.Elevenlabs, Settings.Cheers.VoiceId, Settings.Cheers.Spoken, Settings.Cheers.KeyWords });
            var oldVoiceSettings = voiceSettings();
            var oldChannel = Settings.Channel;
            var oldKey = Settings.Elevenlabs.ApiKey;
            var oldUrl = Settings.Speakerbot.Url;
            var oldAliases = Settings.Speakerbot.Aliases;
            var refused = file.Update(Settings, allowed);

            if (Settings.Channel != oldChannel || (channel != "" && Statuses.Twitch.State == "error"))
            {
                recent.Clear();
                twitch.Connect(Settings.Channel);
            }
            if (Settings.Elevenlabs.ApiKey != oldKey) RefreshElevenLabs(true).Forget();
            if (voiceSettings() != oldVoiceSettings) RemakeQueue();
            var aliases = Settings.Speakerbot.Aliases;
            var isFirst = oldAliases.Count == 0 && aliases.Count > 0;
            if (Settings.Speakerbot.Url != oldUrl || isFirst || (oldAliases.Count > 0 && aliases.Count == 0)) ConnectSpeakerBot();
            if (isFirst) AssignFirstVoice("speakerbot", FromNames(aliases));
            Publish();
            Pump();
            if (refused.Count > 0) throw new UserError("Some settings weren't saved because they aren't valid: " + string.Join(", ", refused));
        }

        // ---------------------------------------------------------------- uploads

        static bool StartsWith(byte[] data, params byte[] start)
        {
            return data.Take(start.Length).SequenceEqual(start);
        }

        /// <summary>Goes by what's inside the file, not its name. Gives null for anything else.</summary>
        static string FileType(bool sound, byte[] data)
        {
            var start = Encoding.ASCII.GetString(data, 0, Math.Min(12, data.Length));
            if (sound)
            {
                if (Regex.IsMatch(start, "^RIFF....WAVE", RegexOptions.Singleline)) return "wav";
                if (start.StartsWith("OggS", StringComparison.Ordinal)) return "ogg";
                return start.StartsWith("ID3", StringComparison.Ordinal) || (data.Length > 1 && data[0] == 0xff && (data[1] & 0xe0) == 0xe0) ? "mp3" : null;
            }
            if (StartsWith(data, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
            if (Regex.IsMatch(start, "^GIF8[79]a")) return "gif";
            if (Regex.IsMatch(start, "^RIFF....WEBP", RegexOptions.Singleline)) return "webp";
            return StartsWith(data, 0xff, 0xd8, 0xff) ? "jpg" : null;
        }

        /// <param name="to">"image" (the alert's picture), "voice" (one voice's picture) or "sound" (the alert sound)</param>
        public void SaveFile(string to, double? voiceId, double? soundMs, byte[] data)
        {
            var type = FileType(to == "sound", data);
            if (type == null) throw new UserError(to == "sound" ? "Use an MP3, WAV or OGG sound." : "Use a PNG, GIF, WebP or JPG image.");
            var voice = to == "voice" ? FindVoice(voiceId) : null;
            var look = Settings.Look;
            var old = voice != null ? voice.Image : to == "sound" ? look.SoundFile : look.Image;
            var name = to + (voice == null ? "" : voice.Id.ToString()) + "-" + DateTime.UtcNow.Ticks + "." + type;
            File.WriteAllBytes(Path.Combine(FileFolder, name), data);
            DeleteFile(old);
            if (voice != null)
            {
                voice.Image = name;
            }
            else if (to == "sound")
            {
                look.Sound = "custom";
                look.SoundFile = name;
                file.Update(look, new Dictionary<string, object> { { "soundMs", soundMs ?? 0 } });
            }
            else
            {
                look.Image = name;
            }
            file.Save();
            Publish();
        }

        void RemoveFile(object request)
        {
            var look = Settings.Look;
            switch (request.TextAt("from"))
            {
                case "voice":
                    var voice = VoiceIn(request);
                    DeleteFile(voice.Image);
                    voice.Image = "";
                    break;
                case "image":
                    DeleteFile(look.Image);
                    look.Image = "";
                    break;
                case "sound":
                    DeleteFile(look.SoundFile);
                    look.Sound = "none";
                    look.SoundFile = "";
                    look.SoundMs = 0;
                    break;
            }
            file.Save();
            Publish();
        }

        void DeleteFile(string name)
        {
            if (name != "") File.Delete(Path.Combine(FileFolder, name));
        }
    }
}

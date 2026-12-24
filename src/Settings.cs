// Settings, saved to data/config.json. Every field with a [Rule] can be changed from the dashboard.

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;

namespace CheerTts
{
    sealed class Settings
    {
        [ChannelRule] public string Channel = "";
        public ElevenLabsSettings Elevenlabs = new ElevenLabsSettings();
        public SpeakerBotSettings Speakerbot = new SpeakerBotSettings();
        public ObsSettings Obs = new ObsSettings();
        public AudioSettings Audio = new AudioSettings();
        public CheerSettings Cheers = new CheerSettings();
        public FilterSettings Filters = new FilterSettings();
        public LookSettings Look = new LookSettings();
        public List<VoiceSettings> Voices = new List<VoiceSettings> { new VoiceSettings(1) };
    }

    sealed class ElevenLabsSettings
    {
        [TextRule(200)] public string ApiKey = "";
        [TextRule(100)] public string Model = "eleven_v4";
    }

    sealed class SpeakerBotSettings
    {
        [SocketAddressRule] public string Url = "ws://127.0.0.1:7680/";
        [ListRule] public List<string> Aliases = new List<string>();
    }

    sealed class ObsSettings
    {
        [SocketAddressRule] public string Url = "ws://127.0.0.1:4455";
        [TextRule(200)] public string Password = "";
        [FlagRule] public bool Enabled = false;
    }

    sealed class AudioSettings
    {
        [OneOfRule("auto", "overlay", "dashboard")] public string Output = "auto";
        [NumberRule(0, 1)] public double Volume = 0.9;
    }

    sealed class CheerSettings
    {
        [FlagRule] public bool On = true;
        [WholeRule(1, 1000000)] public int MinBits = 300;
        [WholeRule(0, 1000000)] public int VoiceId = 1; // 0 = a random one
        [FlagRule] public bool KeyWords = true; // "[goblin] hi" is read by the voice with that key word
        [SpokenRule] public string Spoken = "{message}";
        [FlagRule] public bool ShowEmpty = false;
        [WholeRule(20, 500)] public int MaxLength = 300;
    }

    sealed class FilterSettings
    {
        [FlagRule] public bool StripEmotes = true;
        [FlagRule] public bool AllowTags = false;
        [ListRule] public List<string> BlockedWords = new List<string>();
        [UserListRule] public List<string> BlockedUsers = new List<string>();
    }

    /// <summary>What the alert looks like. Sizes are for a 1920 x 1080 screen.</summary>
    sealed class LookSettings
    {
        [NumberRule(0, 100)] public double X = 50;
        [NumberRule(0, 100)] public double Y = 92;
        [WholeRule(200, 1920)] public int Width = 760;

        [OneOfRule("above", "below", "left", "right")] public string Layout = "above";
        [OneOfRule("left", "center", "right")] public string Align = "center";

        [UploadRule] public string Image = "";
        [WholeRule(40, 1080)] public int ImageSize = 300;
        [OneOfRule("none", "bob", "grow", "shake", "squash")] public string Motion = "bob";
        [WholeRule(0, 300)] public int MotionAmount = 100;

        [TextRule(200)] public string Title = "{name} cheered {bits} bits";
        [FlagRule] public bool ShowMessage = true;
        [OneOfRule("all", "words")] public string Reveal = "all";
        [TextRule(100)] public string Font = "Bahnschrift";
        [WholeRule(100, 900)] public int Weight = 700;
        [FlagRule] public bool Uppercase = false;
        [WholeRule(10, 200)] public int TitleSize = 38;
        [ColorRule] public string TitleColor = "#ffc53d";
        [WholeRule(10, 200)] public int MessageSize = 46;
        [ColorRule] public string MessageColor = "#ffffff";
        [WholeRule(0, 30)] public int OutlineWidth = 0;
        [ColorRule] public string OutlineColor = "#000000";

        [ColorRule] public string BoxColor = "#17132e";
        [WholeRule(0, 100)] public int BoxOpacity = 88;
        [WholeRule(0, 200)] public int BoxRadius = 14;
        [WholeRule(0, 200)] public int BoxPadding = 26;
        [WholeRule(0, 40)] public int BorderWidth = 0;
        [ColorRule] public string BorderColor = "#ffc53d";

        [OneOfRule("none", "fade", "pop", "up", "down", "left", "right")] public string Enter = "pop";
        [WholeRule(0, 3000)] public int EnterMs = 350;
        [NumberRule(0, 30)] public double StaySeconds = 2.5;

        [OneOfRule("none", "ding", "custom")] public string Sound = "none";
        [UploadRule] public string SoundFile = "";
        [WholeRule(0, 10000)] public int SoundMs = 0;
        [NumberRule(0, 1)] public double SoundVolume = 0.7;

        [TextRule(20000)] public string Css = "";
    }

    sealed class VoiceSource
    {
        public string Provider = "windows"; // or "elevenlabs" or "speakerbot"
        public string Id = ""; // "" is the Windows default voice
    }

    sealed class VoiceSettings
    {
        public int Id;
        [VoiceNameRule] public string Name;
        [PhraseListRule] public List<string> Phrases; // the [key words] that switch to it
        [VoiceSourceRule] public VoiceSource Voice = new VoiceSource();
        [StyleRule] public string Style = "";
        [OneOfRule("none", "echo", "cave", "radio", "robot")] public string Effect = "none";
        [NumberRule(0.5, 2)] public double Speed = 1;
        [NumberRule(0.5, 2)] public double Pitch = 1;
        [NumberRule(0, 2)] public double Volume = 1;
        [WholeRule(1, 1000000)] public int MinBits = 1;
        [UploadRule] public string Image = "";

        public VoiceSettings(int id)
        {
            Id = id;
            Name = "voice" + id;
            Phrases = new List<string> { Name };
        }

        /// <summary>True until the streamer (or voice setup) gives it a real name.</summary>
        public bool HasStarterName()
        {
            return Name == "voice" + Id;
        }
    }

    sealed class SettingsFile
    {
        public const int MaxVoices = 24;

        readonly string path;
        public readonly Settings Values = new Settings();

        public SettingsFile(string folder)
        {
            Directory.CreateDirectory(folder);
            path = Path.Combine(folder, "config.json");
            if (!File.Exists(path)) return;
            object saved;
            try
            {
                saved = Json.Parse(File.ReadAllText(path));
            }
            catch (FormatException)
            {
                // Keep the damaged file so nothing (like an API key) is lost for good.
                File.Delete(path + ".broken");
                File.Move(path, path + ".broken");
                Console.Error.WriteLine("Your settings file was damaged, so it was renamed to config.json.broken and settings were reset.");
                return;
            }
            Merge(Values, saved, "");
            var voices = saved.ListAt("voices").Take(MaxVoices).ToList();
            if (voices.Count == 0) return;
            Values.Voices.Clear();
            foreach (var savedVoice in voices)
            {
                var id = (int)(savedVoice.NumberAt("id") ?? 0);
                if (id < 1) id = Values.Voices.Count + 1;
                while (Values.Voices.Any(voice => voice.Id == id)) id++;
                var loaded = new VoiceSettings(id);
                Merge(loaded, savedVoice, "");
                if (savedVoice.At("phrases") == null) loaded.Phrases = new List<string> { Words.CleanPhrase(loaded.Name) }; // saved before key words existed
                Values.Voices.Add(loaded);
            }
        }

        /// <summary>Copies the good values from <paramref name="patch"/> and saves. Returns the names of any that were refused.</summary>
        public List<string> Update(object target, object patch)
        {
            var refused = Merge(target, patch, "");
            Save();
            return refused;
        }

        static List<string> Merge(object target, object patch, string path)
        {
            var refused = new List<string>();
            var changes = patch as IDictionary<string, object>;
            if (changes == null) return refused;
            foreach (var change in changes)
            {
                var field = target.GetType().GetFields().FirstOrDefault(f => Json.CamelCase(f.Name) == change.Key);
                var rule = field == null ? null : (Rule)Attribute.GetCustomAttribute(field, typeof(Rule));
                if (rule != null)
                {
                    var clean = rule.Clean(change.Value);
                    if (clean == null) refused.Add(path + change.Key);
                    else field.SetValue(target, clean);
                }
                else if (field != null && field.FieldType.IsClass && field.FieldType.Name.EndsWith("Settings"))
                {
                    refused.AddRange(Merge(field.GetValue(target), change.Value, path + change.Key + "."));
                }
                // Anything else isn't a setting, so it's ignored.
            }
            return refused;
        }

        /// <summary>Puts the look back to how it came, keeping uploaded files.</summary>
        public void ResetLook()
        {
            var old = Values.Look;
            Values.Look = new LookSettings { Image = old.Image, SoundFile = old.SoundFile, SoundMs = old.SoundMs };
            Save();
        }

        public void Save()
        {
            var temporary = path + ".tmp";
            File.WriteAllText(temporary, Json.Write(Values, true));
            if (File.Exists(path)) File.Replace(temporary, path, null);
            else File.Move(temporary, path);
        }
    }
}

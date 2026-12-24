// Cheers: which ones to read, the line they wait in, and saying them one at a time.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace CheerTts
{
    sealed class Cheer
    {
        public string Id = Guid.NewGuid().ToString();
        public string MessageId = "", Login = "", Name = "", Note = "";
        public string Text = ""; // still has its [key words], which are looked up when it's read
        public int Bits;

        // Only for trying out a voice:
        public string Title;
        public int VoiceId;
        public bool Plain; // say exactly the text

        // While it's waiting or being read:
        public int RandomId;
        public Job Job;
        public string PlayerId; // the page making the sound
        public int Part;
        public Countdown Timer;

        /// <summary>For the queue. The one in the list of recent cheers can be read again later.</summary>
        public Cheer Copy()
        {
            return new Cheer { MessageId = MessageId, Login = Login, Name = Name, Text = Text, Bits = Bits, Title = Title, VoiceId = VoiceId, Plain = Plain };
        }
    }

    /// <summary>The sound of one cheer.</summary>
    sealed class Job
    {
        public List<Part> Parts;
        public bool Over;
        public ElevenLabsError ElevenLabsDown;
    }

    /// <summary>The part of a cheer that's said by one voice.</summary>
    sealed class Part
    {
        public VoiceSettings Voice;
        public string Style = "", Text = "", Spoken = "", Problem = "";
        public double From; // how far into the message it starts, 0 to 1
        public bool FromViewer;
        public Task Ready;
        public byte[] Audio;
        public bool SpeakerBot;
        public double Speed = 1, Pitch = 1; // for the page to do
    }

    sealed partial class App
    {
        const int MaxRecent = 100;
        const int StartTimeoutMs = 12000;
        const int GapMs = 900; // between one message and the next
        const int DingMs = 700; // the built-in alert sound, made in shared.html

        readonly Random random = new Random();
        readonly List<Cheer> queue = new List<Cheer>();
        readonly List<Cheer> recent = new List<Cheer>(); // newest first, so a cheer can be played again
        Cheer current;
        Countdown nextCheer;

        public void HandleChat(ChatMessage message)
        {
            var cheers = Settings.Cheers;
            var filters = Settings.Filters;
            if (message.Bits == 0 || message.FromOtherChannel || filters.BlockedUsers.Contains(message.Login)) return;

            var text = Words.PrepareMessage(message.Text, cheers.KeyWords ? Settings.Voices : null, message.Bits, message.Emotes, filters.StripEmotes, cheers.MaxLength, filters.AllowTags);
            if (text == "" && !cheers.ShowEmpty) return; // bits without a message

            var cheer = new Cheer { MessageId = message.Id, Login = message.Login, Name = message.Name, Bits = message.Bits, Text = text };
            if (new[] { message.Text, Words.StripTags(text), message.Name }.Any(words => Words.ContainsBlocked(words, filters.BlockedWords))) cheer.Note = "Not read: blocked word";
            else if (message.Bits < cheers.MinBits) cheer.Note = "Not read: under " + cheers.MinBits.ToString("N0", CultureInfo.InvariantCulture) + " bits";
            else if (!cheers.On) cheer.Note = "Not read: TTS was off";

            recent.Insert(0, cheer);
            if (recent.Count > MaxRecent) recent.RemoveAt(MaxRecent);
            if (cheer.Note != "") Publish();
            else Enqueue(cheer);
        }

        /// <summary>A mod deleted the message or timed out the viewer: stop it, and don't offer to replay it.</summary>
        void ForgetCheers(Predicate<Cheer> test)
        {
            recent.RemoveAll(test);
            DropWhere(test);
        }

        // ---------------------------------------------------------------- queue

        void Enqueue(Cheer cheer)
        {
            queue.Add(cheer.Copy());
            if (current != null) Prepare(queue[0]);
            Publish();
            Pump();
        }

        void DropWhere(Predicate<Cheer> test)
        {
            foreach (var cheer in queue.FindAll(test)) ForgetSound(cheer);
            queue.RemoveAll(test);
            if (current != null && test(current)) CutOff();
            Publish();
        }

        /// <summary>Stops whatever is being said right now.</summary>
        void CutOff()
        {
            if (current == null) return;
            if (IsUsingSpeakerBot(current)) speakerBot.Stop();
            Finish(current, true);
        }

        static bool IsUsingSpeakerBot(Cheer cheer)
        {
            return cheer.Job != null && cheer.Job.Parts.Any(part => part.SpeakerBot);
        }

        /// <summary>Only one page makes the sound, otherwise OBS and the dashboard would talk over each other.</summary>
        string FindPlayer()
        {
            Func<string, string> latest = role =>
            {
                var page = pages.FindLast(open => open.Role == role && open.Ready);
                return page == null ? null : page.Id;
            };
            var output = Settings.Audio.Output;
            return output == "auto" ? latest("overlay") ?? latest("dashboard") : latest(output);
        }

        bool NeedsPage(Cheer cheer)
        {
            var parts = cheer.Job != null ? cheer.Job.Parts : Split(cheer);
            return parts.Any(part => !(part.Voice.Voice.Provider == "speakerbot" && speakerBot.Connected)) && FindPlayer() == null;
        }

        void Pump()
        {
            if (paused || current != null || queue.Count == 0 || stopped) return;
            if (NeedsPage(queue[0]))
            {
                Publish();
                return;
            }
            current = queue[0];
            queue.RemoveAt(0);
            Publish();
            Speak(current).Forget();
        }

        // ---------------------------------------------------------------- what to say

        /// <summary>The voice for everything outside a [key word].</summary>
        VoiceSettings MainVoice(Cheer cheer)
        {
            var voices = Settings.Voices;
            var wanted = cheer.VoiceId != 0 ? cheer.VoiceId : Settings.Cheers.VoiceId;
            if (wanted == 0)
            {
                if (cheer.RandomId == 0) cheer.RandomId = voices[random.Next(voices.Count)].Id;
                wanted = cheer.RandomId;
            }
            return voices.Find(voice => voice.Id == wanted) ?? voices[0];
        }

        /// <summary>Cuts a cheer into the parts said by different voices.</summary>
        List<Part> Split(Cheer cheer)
        {
            var mainVoice = MainVoice(cheer);
            var phrases = Words.SplitAtKeyWords(cheer.Text, Settings.Cheers.KeyWords && !cheer.Plain ? Settings.Voices : null);
            var total = phrases.Sum(phrase => Words.StripTags(phrase.Text).Length + 1.0);
            var at = 0.0;
            var message = new List<Part>();
            foreach (var phrase in phrases)
            {
                message.Add(new Part
                {
                    Text = (message.Count > 0 ? " " : "") + (Settings.Filters.AllowTags ? phrase.Text : Words.StripTags(phrase.Text)),
                    Style = phrase.Style,
                    Voice = phrase.Voice != null && cheer.Bits >= phrase.Voice.MinBits ? phrase.Voice : mainVoice,
                    From = at / total,
                    FromViewer = true,
                });
                at += Words.StripTags(phrase.Text).Length + 1;
            }

            // Anything the streamer added around {message} is said by the main voice.
            var around = Words.FillTemplate(cheer.Plain ? "{message}" : Settings.Cheers.Spoken, cheer.Name, cheer.Bits, "\0").Split('\0');
            var said = new List<Part>();
            for (var i = 0; i < around.Length; i++)
            {
                said.Add(new Part { Text = around[i], Voice = mainVoice, From = i > 0 ? 1 : 0 });
                if (i < around.Length - 1) said.AddRange(message);
            }

            var parts = new List<Part>();
            foreach (var part in said.Where(part => part.Text.Trim() != ""))
            {
                var last = parts.LastOrDefault();
                if (last == null || last.Voice != part.Voice || last.Style != part.Style)
                {
                    parts.Add(new Part { Voice = part.Voice, Style = part.Style, Text = part.Text, From = part.From, FromViewer = part.FromViewer });
                    continue;
                }
                last.Text += part.Text;
                last.FromViewer |= part.FromViewer;
            }
            parts.RemoveAll(part => part.FromViewer ? !Words.IsSpeakable(part.Text) : !Words.HasWords(part.Text));
            if (parts.Count == 0) parts.Add(new Part { Voice = mainVoice });
            return parts;
        }

        // ---------------------------------------------------------------- making the sound

        /// <summary>Starts making the sound. The next message in line is made early so there's no long gap.</summary>
        Job Prepare(Cheer cheer)
        {
            if (cheer.Job != null) return cheer.Job;
            var job = cheer.Job = new Job { Parts = Split(cheer) };
            Task before = null;
            foreach (var part in job.Parts)
            {
                var actsOutTags = part.Voice.Voice.Provider == "elevenlabs" && ElevenLabs.ActsOutTags(Settings.Elevenlabs.Model);
                part.Spoken = actsOutTags ? part.Text.Trim() : Words.StripTags(part.Text);
                if (part.Style == "") part.Style = Style.Resolve(part.Voice.Style) ?? "";
                // One at a time, because ElevenLabs limits how many can be made at once.
                part.Ready = MakeSoundAfter(before, part, job);
                before = part.Ready;
            }
            return job;
        }

        /// <summary>Stops making a message that won't be read, so it doesn't use up credits.</summary>
        static void ForgetSound(Cheer cheer)
        {
            if (cheer.Job != null) cheer.Job.Over = true;
            cheer.Job = null;
        }

        /// <summary>Something about the voices changed, so anything made early for the queue is out of date.</summary>
        void RemakeQueue()
        {
            queue.ForEach(ForgetSound);
            if (current != null && queue.Count > 0) Prepare(queue[0]);
        }

        async Task MakeSoundAfter(Task before, Part part, Job job)
        {
            if (before != null) await before;
            if (!job.Over) await MakeSound(part, job);
        }

        async Task MakeSound(Part part, Job job)
        {
            var voice = part.Voice.Voice;
            var speed = part.Voice.Speed;
            var pitch = part.Voice.Pitch;
            var plain = Words.StripTags(part.Spoken);
            if (plain == "") return; // nothing to say, so it's only shown
            try
            {
                if (voice.Provider == "speakerbot")
                {
                    if (!speakerBot.Connected) throw new Exception("Speaker.bot isn't connected.");
                    part.SpeakerBot = true;
                    return;
                }
                if (voice.Provider == "elevenlabs")
                {
                    var key = Settings.Elevenlabs.ApiKey;
                    if (key == "") throw new Exception("Add your ElevenLabs API key in Setup to use that voice.");
                    if (job.ElevenLabsDown != null) throw job.ElevenLabsDown;
                    part.Audio = await elevenLabs.Speak(key, voice.Id, part.Spoken, part.Style, Settings.Elevenlabs.Model);
                    part.Speed = speed; // the page does these, since not every model can
                    part.Pitch = pitch;
                    CheckCreditsSoon();
                    return;
                }
            }
            catch (Exception error)
            {
                part.Problem = error.Message;
                // Don't make viewers wait for the other parts to fail too.
                var known = error as ElevenLabsError;
                if (known != null && known.AffectsEveryVoice) job.ElevenLabsDown = known;
            }
            try
            {
                var mood = Style.Get(part.Style);
                part.Audio = await windows.Speak(voice.Provider == "windows" ? voice.Id : "", plain, speed * (mood == null ? 1 : mood.Rate), pitch * (mood == null ? 1 : mood.Pitch));
                if (part.Problem != "") part.Problem += " Used a Windows voice instead.";
            }
            catch (Exception error)
            {
                part.Problem = (part.Problem + " " + error.Message + " Showed the message without reading it.").Trim();
            }
        }

        async Task SoundOf(Part part, Job job)
        {
            await part.Ready;
            if (!part.SpeakerBot || speakerBot.Connected) return;
            part.SpeakerBot = false; // Speaker.bot closed since this was prepared
            await MakeSound(part, job);
        }

        // ---------------------------------------------------------------- saying it

        async Task Speak(Cheer cheer)
        {
            var job = Prepare(cheer);
            await SoundOf(job.Parts[0], job);
            if (current != cheer) return;
            cheer.PlayerId = FindPlayer();
            if (job.Parts[0].Audio != null && cheer.PlayerId == null)
            {
                // The page closed while the voice was being made: put it back and wait.
                current = null;
                queue.Insert(0, cheer);
                Publish();
                return;
            }
            if (queue.Count > 0) Prepare(queue[0]);
            SayPart(cheer, 0);
        }

        /// <summary>The first part also shows the message. The others only change the voice and its picture.</summary>
        void SayPart(Cheer cheer, int index)
        {
            var parts = cheer.Job.Parts;
            var part = parts[index];
            if (part.Problem != "") Note(part.Problem, "error");

            var look = Settings.Look;
            var soundMs = index > 0 ? 0 : look.Sound == "ding" ? DingMs : look.Sound == "custom" && look.SoundFile != "" ? look.SoundMs : 0;
            var talkMs = Words.EstimateSpeechMs(part.Spoken);
            cheer.Part = index;
            if (part.Audio != null && cheer.PlayerId == null) cheer.PlayerId = FindPlayer();
            foreach (var page in pages.ToList())
            {
                page.Send(index > 0 ? "part" : "speak", new
                {
                    cheer.Id,
                    Part = index,
                    cheer.Name,
                    cheer.Bits,
                    cheer.Title,
                    Text = Words.StripTags(cheer.Text),
                    part.Voice.Image,
                    Play = page.Id == cheer.PlayerId,
                    AudioUrl = part.Audio != null ? "/audio/" + cheer.Id + "/" + index : "",
                    part.Speed,
                    part.Pitch,
                    part.Voice.Effect,
                    part.Voice.Volume,
                    SoundMs = soundMs,
                    TalkMs = talkMs,
                    Talking = part.SpeakerBot,
                    part.From,
                    To = index < parts.Count - 1 ? parts[index + 1].From : 1,
                    Last = index == parts.Count - 1,
                });
            }
            if (part.Audio != null && cheer.PlayerId != null)
            {
                cheer.Timer = new Countdown(StartTimeoutMs, () =>
                {
                    Note("A message didn't start playing, so it was skipped.", "error");
                    Finish(cheer);
                });
                return;
            }
            // Nothing reports back when Speaker.bot is done, so go by the length of the message.
            cheer.Timer = new Countdown(soundMs, () =>
            {
                if (part.SpeakerBot && !muted && speakerBot.Connected) speakerBot.Speak(part.Voice.Voice.Id, part.Spoken);
                cheer.Timer = new Countdown(talkMs, () => PartDone(cheer, index).Forget());
            });
        }

        async Task PartDone(Cheer cheer, int index)
        {
            if (current != cheer || cheer.Part != index) return;
            cheer.Timer.Cancel();
            cheer.Part = -1; // between parts
            if (index + 1 >= cheer.Job.Parts.Count)
            {
                Finish(cheer);
                return;
            }
            await SoundOf(cheer.Job.Parts[index + 1], cheer.Job);
            if (current == cheer) SayPart(cheer, index + 1);
        }

        /// <summary>The address is "message id/part". Gives null if that isn't being said right now.</summary>
        public byte[] AudioFor(string address)
        {
            var match = Regex.Match(address, @"^([\w-]+)/([0-9]{1,3})\z");
            if (!match.Success || current == null || current.Id != match.Groups[1].Value || current.Job == null) return null;
            var part = current.Job.Parts.ElementAtOrDefault(int.Parse(match.Groups[2].Value));
            return part == null ? null : part.Audio;
        }

        /// <summary>Reports from the page that is playing the sound.</summary>
        public void Playback(object report)
        {
            var cheer = current;
            var index = (int)(report.NumberAt("part") ?? 0);
            if (cheer == null || cheer.Id != report.TextAt("id") || cheer.PlayerId != report.TextAt("clientId") || cheer.Part != index || cheer.Job.Parts[index].Audio == null) return;
            if (report.TextAt("event") == "started")
            {
                cheer.Timer.Cancel();
                var length = report.NumberAt("durationMs");
                cheer.Timer = new Countdown(length == null ? 60000 : Math.Min(length.Value, 600000) + 3000, () => PartDone(cheer, index).Forget());
            }
            else if (report.TextAt("event") == "finished")
            {
                var error = report.TextAt("error");
                if (!string.IsNullOrEmpty(error)) Note("Couldn't play that message: " + Words.Shorten(error, 120), "error");
                PartDone(cheer, index).Forget();
            }
        }

        void Finish(Cheer cheer, bool cut = false)
        {
            if (current != cheer) return;
            cheer.Timer.Cancel();
            if (cheer.Job != null) cheer.Job.Over = true;
            current = null;
            Broadcast("end", new { cheer.Id, Cut = cut });
            Publish();
            nextCheer.Cancel();
            nextCheer = new Countdown(GapMs, Pump);
        }
    }
}

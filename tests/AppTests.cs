using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading.Tasks;

namespace CheerTts.Tests
{
    /// <summary>The whole bot, connected to stand-ins and with its own empty settings folder.</summary>
    sealed class Bot
    {
        public readonly string Folder = Path.Combine(Path.GetTempPath(), "cheer-tts-" + Guid.NewGuid());
        public readonly FakeTwitch Twitch = new FakeTwitch();
        public readonly FakeElevenLabs Eleven = new FakeElevenLabs();
        public readonly FakeWindows Windows = new FakeWindows();
        public readonly App App;

        Bot()
        {
            App = new App(new AppOptions { DataFolder = Folder, ElevenLabsUrl = Eleven.Url, TwitchUrl = Twitch.Url, TwitchJoinTimeoutMs = 500, Windows = Windows });
            App.Start();
        }

        /// <summary>Starts a bot, tries something with it, and cleans up.</summary>
        public static async Task Try(object settings, Func<Bot, Task> test)
        {
            var bot = new Bot();
            try
            {
                if (settings != null) await bot.Change(settings);
                await test(bot);
            }
            finally
            {
                bot.App.Stop();
                bot.Twitch.Close();
                bot.Eleven.Close();
                Directory.Delete(bot.Folder, true);
            }
        }

        /// <summary>Presses a button on the dashboard.</summary>
        public async Task Do(string type, object details = null)
        {
            Check.True(await App.Act(type, Json.Parse(Json.Write(details ?? new { }))), "there is a " + type);
        }

        public Task Change(object settings)
        {
            return Do("updateSettings", new { patch = settings });
        }

        public Task ChangeVoice(int voiceId, object patch)
        {
            return Do("updateVoice", new { voiceId, patch });
        }

        /// <summary>What the pages get to see.</summary>
        public object State { get { return Json.Parse(Json.Write(App.State())); } }
        public object Current { get { return State.At("current"); } }
        public object[] Queue { get { return State.ListAt("queue"); } }
        public object[] Recent { get { return State.ListAt("recent"); } }
        public string LastProblem { get { return State.ListAt("log")[0].TextAt("text"); } }
        public LookSettings Look { get { return App.Settings.Look; } }
        public List<VoiceSettings> Voices { get { return App.Settings.Voices; } }

        /// <summary>What another copy of the bot would load.</summary>
        public Settings SavedSettings()
        {
            return new App(new AppOptions { DataFolder = Folder, Windows = new FakeWindows() }).Settings;
        }

        public void Cheer(string login, string text, int bits = 300)
        {
            App.HandleChat(new ChatMessage { Id = login + "-" + text, Login = login.ToLowerInvariant(), Name = login, Text = "Cheer" + bits + " " + text, Bits = bits });
        }

        public Task ElevenReady()
        {
            return Check.Until(() => App.Statuses.Elevenlabs.State == "connected", "ElevenLabs");
        }

        public IEnumerable<object[]> Said()
        {
            return Windows.Spoken.Select(said => Check.List(said.Voice, said.Text, said.Rate));
        }
    }

    /// <summary>A pretend browser tab. With auto on, it "plays" each message instantly.</summary>
    sealed class Tab
    {
        readonly Bot bot;
        readonly bool auto;
        public readonly Page Page;
        public readonly List<object> Spoken = new List<object>(), Parts = new List<object>(), Ends = new List<object>();

        public Tab(Bot bot, string role = "overlay", bool auto = true)
        {
            this.bot = bot;
            this.auto = auto;
            Page = new Page { Id = "page-" + Guid.NewGuid(), Role = role, Send = Receive };
            bot.App.AddPage(Page);
            bot.App.SetPageReady(Page.Id, true);
        }

        void Receive(string name, object data)
        {
            if (name == "state") return;
            var message = Json.Parse(Json.Write(data));
            (name == "speak" ? Spoken : name == "part" ? Parts : Ends).Add(message);
            if (auto && name != "end" && message.FlagAt("play") && message.TextAt("audioUrl") != "") Play(message).Forget();
        }

        async Task Play(object message)
        {
            await Task.Yield();
            Report("started", message.TextAt("id"), (int)message.At("part"));
            Report("finished", message.TextAt("id"), (int)message.At("part"));
        }

        public void Report(string what, string id, int part = 0)
        {
            bot.App.Playback(Json.Parse(Json.Write(new { clientId = Page.Id, id, part, durationMs = 5 }).Replace("\"part\"", "\"event\":\"" + what + "\",\"part\"")));
        }

        public Task Count(int count)
        {
            return Check.Until(() => Spoken.Count == count, "message " + count);
        }
    }

    static class AppTests
    {
        static readonly object WithKey = new { elevenlabs = new { apiKey = "test-key-1234" } };

        static object[] Pick(object message, string names)
        {
            return names.Split(' ').Select(message.At).ToArray();
        }

        static Task Quiet(Bot bot)
        {
            return Check.Until(() => bot.Current == null, "the end");
        }

        [Test("out of the box: a 300 bit cheer is shown and read by the Windows voice")]
        public static Task OutOfTheBox()
        {
            return Bot.Try(new { channel = "https://twitch.tv/Streamer" }, async bot =>
            {
                var page = new Tab(bot);
                await Check.Until(() => bot.App.Statuses.Twitch.State == "connected", "Twitch");
                Check.True(bot.Twitch.Received.Contains("JOIN #streamer"), "joined");
                Action<string, string> line = (tags, text) => bot.Twitch.Send("@display-name=Ann;id=m1;room-id=1;" + tags + " :ann!ann@x PRIVMSG #streamer :" + text + "\r\n");
                line("bits=", "just chatting, no bits");
                await Task.Delay(20);
                line("bits=300;source-room-id=2", "Cheer300 sent to another streamer");
                await Task.Delay(20);
                line("bits=299", "Cheer299 not quite enough");
                await Task.Delay(20);
                line("bits=300", "cheer200 hello (streamer) cheer100");
                await page.Count(1);
                Check.Same(Check.List("Ann", 300, "hello (streamer)", true), Pick(page.Spoken[0], "name bits text play"));
                Check.Same(Check.List(new Said { Voice = "", Text = "hello (streamer)", Rate = 1, Pitch = 1 }), bot.Windows.Spoken);
                Check.Same(Check.List("", "Not read: under 300 bits"), bot.Recent.Select(cheer => cheer.At("note")));
                await Quiet(bot);
            });
        }

        [Test("uses ElevenLabs once there is a key, and the streamer picks the voice")]
        public static Task UsesElevenLabs()
        {
            return Bot.Try(WithKey, async bot =>
            {
                await bot.ElevenReady();
                var voice = bot.Voices[0];
                Check.Same(Check.List("My Clone", Check.List("my clone"), "elevenlabs", "clone1"), Check.List(voice.Name, voice.Phrases, voice.Voice.Provider, voice.Voice.Id), "your own voices come first");
                await bot.Do("addVoice");
                await bot.ChangeVoice(2, new { speed = 1.5, pitch = 0.8, effect = "cave", style = "shouting" });
                Check.Same("Rachel", bot.Voices[1].Name);
                Check.Same(Check.List("eleven_v4", "eleven_flash_v2_5"), bot.App.Statuses.Elevenlabs.Models.Select(model => model.Id));

                var page = new Tab(bot);
                await bot.Change(new { cheers = new { voiceId = 2 } });
                bot.Cheer("ann", "(my clone) hello");
                await page.Count(1);
                Check.Same(Check.List("stock1", "[shouting] (my clone) hello"), Pick(bot.Eleven.Spoken[0], "voice text"));
                Check.Same(Check.List(1.5, 0.8, "cave"), Pick(page.Spoken[0], "speed pitch effect"));
            });
        }

        [Test("key words switch voices partway through, and the page plays the parts in order")]
        public static Task KeyWordParts()
        {
            return Bot.Try(new { cheers = new { minBits = 1, spoken = "{name} says {message}!" } }, async bot =>
            {
                var page = new Tab(bot, auto: false);
                await bot.Do("addVoice");
                await bot.ChangeVoice(2, new { phrases = new[] { "Goblin", " [Evil  Goblin] ", "goblin", "" }, speed = 0.5, effect = "robot" });
                Check.Same(Check.List("goblin", "evil goblin"), bot.Voices[1].Phrases);
                bot.Cheer("Ann", "give me [evil goblin] gold [voice1] please");
                await Check.Until(() => page.Spoken.Count == 1 && bot.Windows.Spoken.Count == 3, "all parts to be made");
                Check.Same(Check.List(Check.List("", "Ann says give me", 1), Check.List("modern:Microsoft Zira", "gold", 0.5), Check.List("", "please!", 1)), bot.Said());

                var first = page.Spoken[0];
                var id = first.TextAt("id");
                Check.Same(Check.List("give me gold please", 0, false), Pick(first, "text from last"), "viewers never see the key words");
                Check.Same("give me [evil goblin] gold [voice1] please", bot.Current.At("text"), "but the streamer does");
                await Check.Until(() => bot.App.AudioFor(id + "/2") != null, "the last part's sound");
                foreach (var wrong in new[] { id + "/9", id, "x/0", "" }) Check.True(bot.App.AudioFor(wrong) == null, "no sound at " + wrong);

                page.Report("finished", id);
                page.Report("finished", id); // a repeat must not skip a part
                await Check.Until(() => page.Parts.Count == 1, "part 2");
                Check.Same(Check.List(1, "robot", 0.4, 0.65, 0), Pick(page.Parts[0], "part effect from to soundMs"));
                page.Report("finished", id, 1);
                await Check.Until(() => page.Parts.Count == 2, "part 3");
                Check.Same(Check.List(1, true), Pick(page.Parts[1], "to last"));
                Check.True(bot.Current != null, "still talking");
                page.Report("finished", id, 2);
                Check.True(bot.Current == null, "finished");
            });
        }

        [Test("key words can cost more bits, be turned off, and be changed in a waiting cheer")]
        public static Task KeyWordRules()
        {
            return Bot.Try(new { cheers = new { minBits = 1 } }, async bot =>
            {
                await bot.Do("addVoice");
                await bot.ChangeVoice(2, new { name = "Goblin", minBits = 500 });
                Check.Same(Check.List("goblin"), bot.Voices[1].Phrases, "the key word follows the name until you change it");
                bot.Cheer("ann", "[goblin] cheap", 499);
                bot.Cheer("ann", "[goblin] [sad] rich", 500);
                bot.Cheer("ann", "plain", 500);
                await bot.Do("editCheer", new { id = bot.Queue[2].At("id"), text = "plain [goblin] fancy" });
                var page = new Tab(bot);
                await page.Count(3);
                await Quiet(bot);
                Check.Same(Check.List(Check.List("", "cheap", 1), Check.List("modern:Microsoft Zira", "rich", 0.75), Check.List("", "plain", 1), Check.List("modern:Microsoft Zira", "fancy", 1)), bot.Said());

                await bot.Change(new { cheers = new { keyWords = false } });
                bot.Cheer("ann", "[goblin] nope [whisper] sorry", 500);
                await page.Count(4);
                Check.Same(Check.List("", "nope sorry", 1), bot.Said().Last());
            });
        }

        [Test("each key word has one voice, and old settings get key words from the names")]
        public static Task KeyWordOwners()
        {
            return Bot.Try(null, async bot =>
            {
                await bot.Do("addVoice");
                await bot.ChangeVoice(1, new { phrases = new[] { "goblin", "king" } });
                await Check.Refused(@"\[king\] already switches to voice1", bot.ChangeVoice(2, new { phrases = new[] { "queen", "KING" } }));
                await bot.ChangeVoice(2, new { name = "Goblin" });
                Check.Same(Check.List(Check.List("goblin", "king"), Check.List("zira")), bot.Voices.Select(voice => voice.Phrases));
                await bot.ChangeVoice(1, new { phrases = new string[0] });
                Check.Same(Check.List(Check.List(), Check.List("zira")), bot.SavedSettings().Voices.Select(voice => voice.Phrases));
                File.WriteAllText(Path.Combine(bot.Folder, "config.json"), "{\"voices\":[{\"id\":1,\"name\":\"Old Name\"}]}");
                Check.Same(new[] { Check.List("old name") }, bot.SavedSettings().Voices.Select(voice => voice.Phrases));
            });
        }

        [Test("ElevenLabs reads the parts one at a time, and gives up on the rest of a cheer if it is down")]
        public static Task ElevenLabsParts()
        {
            return Bot.Try(new { elevenlabs = new { apiKey = "test-key-1234" }, cheers = new { minBits = 1 } }, async bot =>
            {
                await bot.ElevenReady();
                await bot.Do("addVoice");
                var page = new Tab(bot);
                bot.Cheer("ann", "[rachel] one [my clone] two [whisper] three");
                await page.Count(1);
                await Quiet(bot);
                Check.Same(Check.List(Check.List("stock1", "one"), Check.List("clone1", "two"), Check.List("clone1", "[whispering] three")), bot.Eleven.Spoken.Select(said => Pick(said, "voice text")));
                bot.Eleven.FailWith = 402;
                bot.Cheer("ann", "[rachel] four [my clone] five");
                await page.Count(2);
                await Quiet(bot);
                Check.Same(Check.List("four", "five"), bot.Windows.Spoken.Select(said => said.Text));
                Check.Same(1, bot.Eleven.Failed, "it was only asked once");
            });
        }

        [Test("skipping stops the parts that are left")]
        public static Task Skipping()
        {
            return Bot.Try(null, async bot =>
            {
                await bot.Do("addVoice");
                var page = new Tab(bot, auto: false);
                bot.Windows.SlowMs = 60;
                bot.Cheer("ann", "one [zira] two [voice1] three [zira] four");
                await page.Count(1);
                await bot.Do("skip");
                var made = bot.Windows.Spoken.Count;
                await Task.Delay(400);
                Check.True(bot.Windows.Spoken.Count <= made + 1 && bot.Windows.Spoken.Count < 4, "the rest is not made");
                Check.Same(0, page.Parts.Count);
            });
        }

        [Test("small, blocked, ignored and switched-off cheers are not read, but can be played by hand")]
        public static Task NotRead()
        {
            return Bot.Try(new { cheers = new { minBits = 50 }, filters = new { blockedWords = new[] { "heck" }, blockedUsers = new[] { "@Troll" } } }, async bot =>
            {
                await bot.Do("setPaused", new { paused = true });
                bot.Cheer("ann", "too small", 49);
                bot.Cheer("bob", "what the h3ck");
                bot.Cheer("heck", "rude name");
                bot.Cheer("troll", "hi");
                bot.Cheer("cat", ""); // bits with no message
                await bot.Change(new { cheers = new { on = false } });
                bot.Cheer("dan", "anyone there");
                Check.Same(0, bot.Queue.Length);
                Check.Same(Check.List("Not read: TTS was off", "Not read: blocked word", "Not read: blocked word", "Not read: under 50 bits"), bot.Recent.Select(cheer => cheer.At("note")));
                await bot.Do("replay", new { id = bot.Recent[3].At("id") });
                Check.Same("too small", bot.Queue[0].At("text"));
                Check.Same("", bot.Recent[3].At("note"));
            });
        }

        [Test("says what you tell it to, and can show cheers without a message")]
        public static Task Template()
        {
            return Bot.Try(new { cheers = new { spoken = "{name} gave {bits} bits. {message}", showEmpty = true } }, async bot =>
            {
                var page = new Tab(bot);
                bot.Cheer("Ann", "hello");
                await page.Count(1);
                await Quiet(bot);
                bot.Cheer("Bob", "");
                await page.Count(2);
                Check.Same(Check.List("Ann gave 300 bits. hello", "Bob gave 300 bits."), bot.Windows.Spoken.Select(said => said.Text));
                Check.Same(Check.List("hello", ""), page.Spoken.Select(message => message.At("text")));
                await Check.Refused("Keep {message}", bot.Change(new { cheers = new { spoken = "thanks" } }));
            });
        }

        [Test("waiting cheers can be edited or removed")]
        public static Task Editing()
        {
            return Bot.Try(null, async bot =>
            {
                var page = new Tab(bot, auto: false);
                foreach (var text in new[] { "one", "two", "three", "four" }) bot.Cheer("ann", text);
                await Check.Until(() => page.Spoken.Count == 1 && bot.Windows.Spoken.Count == 2, "the next one to be made early");
                await bot.Do("editCheer", new { id = bot.Queue[0].At("id"), text = " nicer words " });
                await bot.Do("removeCheer", new { id = bot.Queue[1].At("id") });
                await Check.Refused("Type a message", bot.Do("editCheer", new { id = bot.Queue[0].At("id"), text = " " }));
                page.Report("finished", bot.Current.TextAt("id"));
                await page.Count(2);
                Check.Same("nicer words", page.Spoken[1].At("text"));
                Check.Same(Check.List("one", "two", "nicer words", "four"), bot.Windows.Spoken.Select(said => said.Text));
                Check.Same(Check.List("four"), bot.Queue.Select(cheer => cheer.At("text")));
            });
        }

        [Test("changing the voice applies to cheers already waiting")]
        public static Task ChangingVoice()
        {
            return Bot.Try(null, async bot =>
            {
                await bot.Do("addVoice");
                var page = new Tab(bot, auto: false);
                bot.Cheer("ann", "one");
                bot.Cheer("ann", "two");
                await Check.Until(() => page.Spoken.Count == 1 && bot.Windows.Spoken.Count == 2, "both to be made");
                await bot.Change(new { cheers = new { voiceId = 2 } });
                Check.Same(Check.List("modern:Microsoft Zira", "two", 1), bot.Said().ElementAt(2));
                await bot.Do("removeVoice", new { voiceId = 2 });
                Check.Same(1, bot.App.Settings.Cheers.VoiceId);
                await Check.Refused("at least one voice", bot.Do("removeVoice", new { voiceId = 1 }));
            });
        }

        [Test("a random voice uses all of them, and paid messages are never dropped")]
        public static Task RandomVoice()
        {
            return Bot.Try(new { cheers = new { voiceId = 0 } }, async bot =>
            {
                await bot.Do("addVoice");
                var page = new Tab(bot, auto: false);
                for (var i = 0; i < 40; i++) bot.Cheer("ann", "number " + i);
                await page.Count(1);
                Check.Same(39, bot.Queue.Length);
                // The next one in line is made early, so removing them one by one goes through all the voices.
                while (bot.Queue.Length > 1)
                {
                    await bot.Do("removeCheer", new { id = bot.Queue[0].At("id") });
                    await bot.Do("editCheer", new { id = bot.Queue[0].At("id"), text = "x" });
                }
                Check.Same(2, bot.Windows.Spoken.Select(said => said.Voice).Distinct().Count());
            });
        }

        [Test("says so when the channel does not exist, and reconnects when Twitch drops")]
        public static Task TwitchTrouble()
        {
            return Bot.Try(new { channel = "nosuchchannel" }, async bot =>
            {
                var twitch = bot.App.Statuses.Twitch;
                await Check.Until(() => twitch.State == "error", "channel not found");
                Check.Matches("nosuchchannel", twitch.Error);
                await bot.Change(new { channel = "streamer" });
                await Check.Until(() => twitch.State == "connected", "connected");
                bot.Twitch.DropAll();
                await Check.Until(() => twitch.State == "connecting", "drop noticed");
                await Check.Until(() => twitch.State == "connected", "reconnected");
                Check.Same(2, bot.Twitch.Received.Count(line => line == "JOIN #streamer"));
                await Check.Refused("Twitch channel name", bot.Change(new { channel = "not a channel" }));
            });
        }

        [Test("OBS makes the sound when it is open, otherwise the dashboard does, never both")]
        public static Task OnePlayer()
        {
            return Bot.Try(null, async bot =>
            {
                bot.Cheer("ann", "one");
                Check.Same(true, bot.State.At("waiting"), "waits for somewhere to play");
                var dashboard = new Tab(bot, "dashboard", false);
                await dashboard.Count(1);
                Check.Same(true, dashboard.Spoken[0].At("play"));
                var overlay = new Tab(bot, "overlay", false);
                bot.Cheer("ann", "two");
                var id = bot.Current.TextAt("id");
                overlay.Report("finished", id); // not the page playing it
                Check.True(bot.Current != null, "still talking");
                dashboard.Report("finished", id);
                await overlay.Count(1);
                Check.Same(Check.List(true, false), Check.List(overlay.Spoken[0].At("play"), dashboard.Spoken[1].At("play")));
                bot.App.RemovePage(overlay.Page);
                Check.True(bot.Current == null, "moves on if the playing page closes");
            });
        }

        [Test("deleting a cheer or timing out the viewer stops it for good")]
        public static Task Moderation()
        {
            return Bot.Try(new { channel = "streamer" }, async bot =>
            {
                var page = new Tab(bot, auto: false);
                await Check.Until(() => bot.App.Statuses.Twitch.State == "connected", "Twitch");
                foreach (var text in new[] { "one", "two", "three" }) bot.Cheer("ann", text);
                bot.Cheer("bob", "innocent");
                await page.Count(1);
                bot.Twitch.Send("@login=ann;target-msg-id=ann-two :tmi.twitch.tv CLEARMSG #streamer :two\r\n");
                await Check.Until(() => bot.Queue.Length == 2, "deleted");
                Check.Same(Check.List("three", "innocent"), bot.Queue.Select(cheer => cheer.At("text")));
                bot.Twitch.Send("@ban-duration=600 :tmi.twitch.tv CLEARCHAT #streamer :ann\r\n");
                await Check.Until(() => bot.Queue.Length == 1 && bot.Current == null, "silenced");
                Check.Same(Check.List("bob"), bot.Recent.Select(cheer => cheer.At("name")));
                Check.True(page.Ends.Any(end => end.FlagAt("cut")), "cut off");
            });
        }

        [Test("falls back to a Windows voice, and still shows the cheer if that fails too")]
        public static Task Fallback()
        {
            return Bot.Try(WithKey, async bot =>
            {
                var page = new Tab(bot);
                await bot.ElevenReady();
                bot.Eleven.FailWith = 402;
                bot.Cheer("ann", "hello");
                await page.Count(1);
                Check.Same(Check.List("", "hello", 1), bot.Said().First());
                Check.Matches("out of credits.*Used a Windows voice", bot.LastProblem);
                await Quiet(bot);

                bot.Windows.Broken = true;
                bot.Cheer("ann", "silent");
                await page.Count(2);
                Check.Same(Check.List("", "silent"), Pick(page.Spoken[1], "audioUrl text"));
                Check.Matches("Showed the message without reading it", bot.LastProblem);
            });
        }

        [Test("reports a rejected ElevenLabs key")]
        public static Task WrongKey()
        {
            return Bot.Try(new { elevenlabs = new { apiKey = "wrong" } }, async bot =>
            {
                await Check.Until(() => bot.App.Statuses.Elevenlabs.State == "error", "the error");
                Check.Matches("didn't accept the API key", bot.App.Statuses.Elevenlabs.Error);
            });
        }

        [Test("Speaker.bot: uses its documented format, stops on skip and falls back when closed")]
        public static Task UsesSpeakerBot()
        {
            return Bot.Try(null, async bot =>
            {
                var speaker = new FakeWebSocket();
                var page = new Tab(bot);
                await bot.Change(new { speakerbot = new { url = speaker.Url, aliases = new[] { "Goblin", " King ", "Goblin" } } });
                await Check.Until(() => bot.App.Statuses.Speakerbot.State == "connected", "Speaker.bot");
                Check.Same(Check.List("Goblin", new VoiceSource { Provider = "speakerbot", Id = "Goblin" }), Check.List(bot.Voices[0].Name, bot.Voices[0].Voice));
                Check.Same(Check.List("Goblin", "King"), bot.App.Settings.Speakerbot.Aliases);
                bot.Cheer("ann", "hello");
                await Check.Until(() => speaker.Received.Count == 1, "the request");
                var request = Json.Parse(speaker.Received[0]);
                Check.True(request.TextAt("id") != null, "it has an id");
                Check.Same(Check.List("Speak", "Goblin", "hello", true), Pick(request, "request voice message badWordFilter"));
                Check.Same(Check.List("", true), Pick(page.Spoken[0], "audioUrl talking"));
                await bot.Do("skip");
                await Check.Until(() => speaker.Received.Count == 2, "the stop");
                Check.Same("Stop", Json.Parse(speaker.Received[1]).At("request"));

                await bot.Do("setMuted", new { muted = true });
                bot.Cheer("ann", "quiet");
                await page.Count(2);
                await Task.Delay(100);
                Check.Same(2, speaker.Received.Count, "muted cheers are shown, not spoken");
                await bot.Do("skip");
                speaker.Close();
                await Check.Until(() => bot.App.Statuses.Speakerbot.State != "connected", "closed");
                bot.Cheer("ann", "still here");
                await Check.Until(() => bot.Windows.Spoken.Count == 1, "the Windows voice");
                Check.Same("still here", bot.Windows.Spoken[0].Text);
            });
        }

        [Test("Speaker.bot and other voices can share a cheer")]
        public static Task SharedCheer()
        {
            return Bot.Try(null, async bot =>
            {
                var speaker = new FakeWebSocket();
                await bot.Change(new { speakerbot = new { url = speaker.Url, aliases = new[] { "Goblin" } } });
                await Check.Until(() => bot.App.Statuses.Speakerbot.State == "connected", "Speaker.bot");
                await bot.Do("addVoice");
                await bot.ChangeVoice(2, new { voice = new { provider = "windows", id = "modern:Microsoft Zira" }, name = "Zira" });
                var page = new Tab(bot);
                bot.Cheer("ann", "hi [zira] hello");
                await Check.Until(() => speaker.Received.Count > 0, "the request");
                Check.Same("hi", Json.Parse(speaker.Received.Last()).At("message"));
                Check.Same(0, page.Parts.Count, "waits for Speaker.bot to finish");
                await Check.Until(() => page.Parts.Count == 1, "the second voice");
                await Quiet(bot);
                Check.Same(Check.List("hello"), bot.Windows.Spoken.Select(said => said.Text));
                speaker.Close();
            });
        }

        [Test("connects to OBS and adds itself, without showing the password to pages")]
        public static Task ConnectsToObs()
        {
            return Bot.Try(null, async bot =>
            {
                var obs = new FakeObs();
                await bot.Do("connectObs", new { url = obs.Url, password = "obs-test" });
                await Check.Until(() => bot.App.Statuses.Obs.Scenes.Count == 2, "the scenes");
                await bot.Do("addToObs", new { scene = "Game" });
                Check.Same(true, bot.App.Statuses.Obs.Added);
                Check.Same(true, bot.State.At("settings").At("obs").At("hasPassword"));
                Check.True(!Json.Write(bot.State).Contains("obs-test"), "no password");
                await bot.Do("disconnectObs");
                await Check.Refused("isn't connected", bot.Do("addToObs", new { scene = "Game" }));
                await Check.Refused("start with ws://", bot.Do("connectObs", new { url = "http://nope" }));
                obs.Close();
            });
        }

        [Test("settings survive a restart, bad values are refused and a damaged file is kept")]
        public static Task SavesSettings()
        {
            return Bot.Try(null, async bot =>
            {
                await bot.Change(new { cheers = new { maxLength = 120 }, look = new { x = 12.5, font = "Impact", image = "../../secret.png" } });
                await bot.Do("addVoice");
                await bot.Do("addVoice");
                await bot.ChangeVoice(2, new { name = " Evil  Goblin ", pitch = 9, image = "nope.png" });
                await bot.Do("removeVoice", new { voiceId = 1 });
                await Check.Refused("already called", bot.ChangeVoice(3, new { name = "evil goblin" }));
                await Check.Refused("Type a name", bot.ChangeVoice(3, new { name = "  " }));
                await Check.Refused("audio.output", bot.Change(new { audio = new { output = "moon" } }));
                await Check.Refused("titleColor", bot.Change(new { look = new { titleColor = "red;}" } }));

                var again = bot.SavedSettings();
                Check.Same(Check.List(120, 12.5, "Impact", ""), Check.List(again.Cheers.MaxLength, again.Look.X, again.Look.Font, again.Look.Image));
                Check.Same(Check.List(Check.List(2, "Evil Goblin", 2, ""), Check.List(3, "voice3", 1, "")), again.Voices.Select(voice => Check.List(voice.Id, voice.Name, voice.Pitch, voice.Image)));

                var config = Path.Combine(bot.Folder, "config.json");
                File.WriteAllText(config, "{oops");
                Check.Same(300, bot.SavedSettings().Cheers.MaxLength);
                Check.Same("{oops", File.ReadAllText(config + ".broken"));
            });
        }
    }
}

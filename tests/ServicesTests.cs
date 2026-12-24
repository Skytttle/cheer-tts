using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Threading.Tasks;

namespace CheerTts.Tests
{
    static class ServicesTests
    {
        static readonly Task Done = Task.FromResult(true);

        [Test("accepts channel names, @names and links")]
        public static Task Channels()
        {
            foreach (var input in new[] { "Some_One", "@some_one", "#some_one", " https://www.twitch.tv/Some_One?x=1 ", "twitch.tv/some_one/videos" }) Check.Same("some_one", Twitch.NormalizeChannel(input), input);
            foreach (var input in new[] { "", "a", "has space", "emoji😀", null }) Check.Same("", Twitch.NormalizeChannel(input));
            return Done;
        }

        static ChatMessage Read(string line)
        {
            return Twitch.ToMessage(Twitch.ParseLine(line));
        }

        [Test("parses a cheer")]
        public static Task Parses()
        {
            var line = "@badges=bits/100;bits=100;display-name=Test\\sUser;emotes=25:9-13;id=abc;room-id=1 :tester!tester@tester.tmi.twitch.tv PRIVMSG #chan :Cheer100 Kappa hello : world";
            Check.Same(new ChatMessage { Id = "abc", Login = "tester", Name = "Test User", Text = "Cheer100 Kappa hello : world", Emotes = "25:9-13", Bits = 100 }, Read(line));
            Check.Same(0, Read(":a!a@a PRIVMSG #c :hi").Bits);
            foreach (var broken in new[] { "", "@", ":", "@a=b", ":x", "PRIVMSG", "@bits=99999999999 :a PRIVMSG" }) Read(broken); // must not crash
            return Done;
        }

        [Test("knows when a Shared Chat cheer went to another streamer")]
        public static Task SharedChat()
        {
            Check.Same(true, Read("@bits=1;room-id=1;source-room-id=2 :a!a@a PRIVMSG #c :Cheer1 hi").FromOtherChannel);
            Check.Same(false, Read("@bits=1;room-id=1;source-room-id=1 :a!a@a PRIVMSG #c :Cheer1 hi").FromOtherChannel);
            return Done;
        }

        [Test("unwraps /me and replies, keeping emote positions right")]
        public static Task Replies()
        {
            Check.Same("waves", Read(":a!a@a PRIVMSG #c :\u0001ACTION waves\u0001").Text);
            var reply = Read("@reply-parent-msg-id=1;emotes=25:5-9 :a!a@a PRIVMSG #c :@bob Kappa hi");
            Check.Same(Check.List("Kappa hi", "25:0-4"), Check.List(reply.Text, reply.Emotes));
            return Done;
        }

        [Test("reads and writes JSON")]
        public static Task JsonBothWays()
        {
            var text = "{\"text\":\"\\u003ctag\\u003e \\\"quotes\\\" \\\\ line\\nend 😀\",\"list\":[1,0.05,-2.5,true,null],\"empty\":{},\"none\":[]}";
            Check.Same(text, Json.Write(Json.Parse(text)));
            Check.Same(Json.Parse(text), Json.Parse(Json.Write(Json.Parse(text), true)), "with line breaks");
            foreach (var broken in new[] { "", " ", "{oops", "{\"a\":}" })
            {
                var refused = false;
                try { Json.Parse(broken); }
                catch (FormatException) { refused = true; }
                Check.True(refused, "refuses " + broken);
            }
            return Done;
        }

        [Test("sends style tags only to models that act them out")]
        public static Task StyleTags()
        {
            var v4 = ElevenLabs.BuildRequest("hi", "whispering", "eleven_v4");
            Check.Same(Check.List("[whispering] hi", null), Check.List(v4["text"], v4["voice_settings"].At("speed")));
            var flash = ElevenLabs.BuildRequest("[laughs] hi", "shouting", "eleven_flash_v2_5");
            Check.Same(Check.List("hi", 0.15), Check.List(flash["text"], flash["voice_settings"].At("stability")));
            return Done;
        }

        [Test("explains ElevenLabs errors in both the new and old formats")]
        public static Task Errors()
        {
            Func<int, string, ElevenLabsError> explain = (status, body) => ElevenLabsError.Explain(status, body == null ? null : Json.Parse(body));
            Check.Same("credits", explain(402, "{\"detail\":{\"code\":\"insufficient_credits\"}}").Code);
            Check.Same("credits", explain(401, "{\"detail\":{\"status\":\"quota_exceeded\"}}").Code);
            Check.Same("permission", explain(401, "{\"detail\":{\"status\":\"missing_permissions\",\"message\":\"needs voices_read\"}}").Code);
            Check.Same("key", explain(401, null).Code);
            Check.Same("busy", explain(429, null).Code);
            Check.Matches("bad text", explain(422, "{\"detail\":[{\"msg\":\"bad text\"}]}").Message);
            return Done;
        }

        static async Task Connect(Obs obs, FakeObs fake)
        {
            var connected = false;
            Action done = () => connected = true;
            obs.Connected += done;
            obs.Connect(fake.Url, "obs-test");
            await Check.Until(() => connected, "OBS");
            obs.Connected -= done;
        }

        [Test("OBS: adds the overlay once, fills the canvas and leaves the sound audible")]
        public static async Task ObsInstall()
        {
            var fake = new FakeObs();
            var obs = new Obs();
            await Connect(obs, fake);
            Check.Same(new { Scenes = new[] { "Starting soon", "Game" }, CurrentScene = "Game", Added = false }, await obs.Look());
            await obs.Install("Game", "http://127.0.0.1:4747/overlay", "C:\\bot folder\\obs-overlay.html");
            var created = fake.Call("CreateInput");
            var settings = created.At("inputSettings");
            Check.Same(Check.List("browser_source", "C:/bot folder/obs-overlay.html", 1920, false), Check.List(created.At("inputKind"), settings.At("local_file"), settings.At("width"), settings.At("reroute_audio")));
            var transform = fake.Call("SetSceneItemTransform").At("sceneItemTransform");
            Check.Same(Check.List(2560, 1440), Check.List(transform.At("boundsWidth"), transform.At("boundsHeight")));

            fake.Calls.Clear();
            await obs.Install("Game", "http://127.0.0.1:5000/overlay", "");
            Check.Same(Check.List("SetInputSettings"), fake.Calls.Select(call => call.Key).Where(type => !type.StartsWith("Get")), "a second time only updates it");
            Check.Same("http://127.0.0.1:5000/overlay", fake.Call("SetInputSettings").At("inputSettings").At("url"));
            await obs.Install("Starting soon", "http://127.0.0.1:5000/overlay", "");
            Check.Same(Check.List("Game", "Starting soon"), fake.Items);
            Check.Same(true, (await obs.Look()).Added);
            obs.Disconnect();
            fake.Close();
        }

        [Test("OBS: sends sound through OBS when it has no desktop audio, and never replaces your own source")]
        public static async Task ObsSound()
        {
            var fake = new FakeObs { DesktopAudio = false };
            var taken = new FakeObs();
            taken.Inputs.Add(new Dictionary<string, object> { { "inputName", Obs.SourceName }, { "inputKind", "image_source" } });
            var obs = new Obs();
            await Connect(obs, fake);
            await obs.Install("Game", "http://x/", "");
            Check.Same(true, fake.Call("CreateInput").At("inputSettings").At("reroute_audio"));
            Check.Same("OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT", fake.Call("SetInputAudioMonitorType").At("monitorType"));
            await Connect(obs, taken);
            await Check.Refused("already has something else", obs.Install("Game", "http://x/", ""));
            obs.Disconnect();
            fake.Close();
            taken.Close();
        }

        [Test("OBS: explains a wrong password and stops trying it")]
        public static async Task ObsPassword()
        {
            var fake = new FakeObs();
            var obs = new Obs();
            var problem = "";
            obs.StatusChanged += (state, error) => { if (state == "error") problem = error; };
            obs.Connect(fake.Url, "nope");
            await Check.Until(() => problem != "", "the error");
            Check.Matches("didn't accept that password", problem);
            obs.Disconnect();
            fake.Close();
        }

        [Test("the real Windows voices make audio, faster when asked")]
        public static async Task RealVoices()
        {
            var windows = new WindowsVoices();
            string state = "", problem = "";
            windows.StatusChanged += (newState, error) =>
            {
                state = newState;
                problem = error;
            };
            windows.Start();
            await Check.Until(() => state != "" && state != "starting", "the voices");
            Check.Same(Check.List("connected", ""), Check.List(state, problem));
            Check.True(windows.Voices.Count > 0 && windows.Fonts.Count > 0, "finds voices and fonts");
            foreach (var voice in windows.Voices)
            {
                var text = "Quotes \"and\" <tags> $(are) `fine` 😀";
                var both = await Task.WhenAll(windows.Speak(voice.Id, text, 1, 1), windows.Speak(voice.Id, text, 2, 1));
                Check.Same("RIFF", Encoding.ASCII.GetString(both[0], 0, 4), voice.Name);
                Check.True(both[1].Length < both[0].Length * 0.75, voice.Name + " is faster");
            }
        }
    }
}

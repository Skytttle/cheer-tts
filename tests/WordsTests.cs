using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace CheerTts.Tests
{
    static class WordsTests
    {
        static readonly Task Done = Task.FromResult(true);

        static VoiceSettings Voice(string name, params string[] phrases)
        {
            return new VoiceSettings(1) { Name = name, Phrases = phrases.ToList() };
        }

        static readonly List<VoiceSettings> Voices = new List<VoiceSettings> { Voice("Goblin", "goblin", "little guy"), Voice("King", "mr king"), Voice("Robot", "robot2", "<3") };

        static string TextOf(string raw, int bits = 0, string emotes = "", bool stripEmotes = true, int maxLength = 300, bool allowTags = false)
        {
            return Words.PrepareMessage(raw, Voices, bits, emotes, stripEmotes, maxLength, allowTags);
        }

        /// <summary>What each voice says, like "Goblin whispering: hi".</summary>
        static List<string> PartsOf(string raw, int bits = 0)
        {
            return Words.SplitAtKeyWords(TextOf(raw, bits), Voices).Select(part => ((part.Voice == null ? "" : part.Voice.Name) + " " + part.Style).Trim() + ": " + part.Text).ToList();
        }

        static string Repeat(string text, int times)
        {
            return string.Concat(Enumerable.Repeat(text, times));
        }

        [Test("takes the cheer itself out of the message, wherever it is")]
        public static Task Cheermotes()
        {
            Action<string, int, string> gives = (text, bits, expected) => Check.Same(expected, Regex.Replace(Words.RemoveCheermotes(text, bits), @"\s+", " ").Trim(), text);
            gives("Cheer100 hello", 100, "hello");
            gives("hello Cheer50 there cheer50", 100, "hello there");
            gives("4Head1 PJSalt10 hi", 11, "hi");
            gives("Cheer100", 100, "");
            // Channels' own cheermotes, without mistaking other words with numbers for them.
            gives("dougCheer500 my ps5 plays mp3 files", 500, "my ps5 plays mp3 files");
            gives("my ps5 broke dougCheer500", 500, "my ps5 broke");
            gives("Cheer100 i love ps5", 100, "i love ps5");
            gives("i got a ps5", 0, "i got a ps5");
            return Done;
        }

        [Test("a key word in square brackets changes the voice for the text after it")]
        public static Task KeyWords()
        {
            Check.Same(Check.List(": hi", "Goblin: gold", "King: never"), PartsOf("Cheer100 hi [goblin] gold [mr king] never", 100));
            Check.Same(Check.List("Goblin: gold"), PartsOf("[goblin] gold Cheer100", 100));
            Check.Same(Check.List(": one", "Goblin: two", "Goblin: three"), PartsOf("one[GOBLIN]two[ Little   Guy ]three"));
            Check.Same(Check.List("Robot: beep", "Robot: boop"), PartsOf("Cheer5 [robot2] beep [<3] boop", 5));
            Check.Same("[goblin] a [mr king] b", TextOf("[goblin] a [mr king] b"), "they stay in the text, so they can be edited");
            Check.Same("evil king", Words.CleanPhrase(" [Evil,  KING] "));
            return Done;
        }

        [Test("styles work in square brackets too, with or without a voice")]
        public static Task Styles()
        {
            Check.Same(Check.List("whispering: hi"), PartsOf("[whisper] hi"));
            Check.Same(Check.List("Goblin whispering: hi"), PartsOf("[goblin][whisper] hi"));
            Check.Same(Check.List("Goblin whispering: hi", "Goblin angry: no", "King: stop"), PartsOf("[whisper] [goblin] hi [angry] no [mr king] stop"));
            Check.True(Style.Get(Words.SplitAtKeyWords("[random] hi", Voices)[0].Style) != null, "random is a real style");
            Check.Same("Ghost", Words.SplitAtKeyWords("[whisper] boo", new[] { Voice("Ghost", "whisper") })[0].Voice.Name, "the streamer's own key words win");
            Check.Same(null, Style.Resolve("toString"));
            return Done;
        }

        [Test("unknown key words are left out, and other brackets are read as they are")]
        public static Task UnknownKeyWords()
        {
            Check.Same(Check.List("Goblin: hi there"), PartsOf("[goblin] hi [potato] there"));
            Check.Same(Check.List(": (goblin) hi, goblin: hi"), PartsOf("(goblin) hi, goblin: hi"));
            Check.Same(Check.List(": goblin hi"), PartsOf("[goblin hi"));
            Check.Same("hi there", Words.PrepareMessage("[goblin] hi [whisper] there", null), "when viewers may not use key words");
            return Done;
        }

        [Test("one cheer cannot ask for hundreds of voices")]
        public static Task ManyKeyWords()
        {
            var parts = Words.SplitAtKeyWords(Repeat("[goblin] a [mr king] b ", 40), Voices);
            Check.Same(12, parts.Count);
            Check.Same(Repeat("a b ", 40).Trim(), Words.StripTags(string.Join(" ", parts.Select(part => part.Text))), "nothing is lost");
            return Done;
        }

        [Test("real cheers seen on Twitch")]
        public static Task RealCheers()
        {
            Check.Same("do more content videos too", TextOf("cheer1 do more content videos too", 1));
            Check.Same("", TextOf(Repeat("Cheer1 ", 20), 20));
            return Done;
        }

        [Test("fills in templates, with one bit in the singular")]
        public static Task Templates()
        {
            Check.Same("Ann cheered 1,500 bits", Words.FillTemplate("{name} cheered {bits} bits", "Ann", 1500, ""));
            Check.Same("Ann cheered 1 bit. I have 1 bits {name}", Words.FillTemplate("{name} cheered {bits} bits. {message}", "Ann", 1, "I have 1 bits {name}"));
            return Done;
        }

        [Test("removes links, spam and unapproved sound tags")]
        public static Task Spam()
        {
            Check.Same("go to now", TextOf("go to https://evil.example/x?y=1 now"));
            Check.Same("visit ok", TextOf("visit sketchy.gg/free ok"));
            Check.Same("i ate 3.5 pies. they were good", TextOf("i ate 3.5 pies. they were good"));
            Check.Same("AAA", TextOf("AAAAAAAAAAAAAAA"));
            Check.Same("😀😀😀", TextOf(Repeat("😀", 9)));
            Check.Same("a b 👩‍💻", TextOf("a\u200b\u0007b 👩‍💻"), "invisible characters go, but emoji stay together");
            Check.Same("hi break time=\"9s\"/", TextOf("[explosion] hi <break time=\"9s\"/>"));
            Check.Same("[explosion] hi", TextOf("[explosion] hi", allowTags: true));
            Check.Same("a b c", TextOf("a ] b [ c", allowTags: true));
            Check.Same("hi", Words.StripTags("[laughs] hi [sighs]"));
            return Done;
        }

        [Test("has no text when there is nothing to say")]
        public static Task Nothing()
        {
            foreach (var raw in new[] { "", "   ", "...", "https://a.com", "[sad]", "[goblin]", "[goblin] ... [mr king]", "[laughs]" }) Check.Same("", TextOf(raw), raw);
            Check.Same("", TextOf("Cheer100", 100));
            Check.Same("?", TextOf("?"));
            Check.Same("\ud83d x", TextOf("\ud83d x"), "half an emoji is no problem");
            return Done;
        }

        [Test("cuts long messages at a word")]
        public static Task Long()
        {
            Check.Same(Repeat("word ", 10).Trim(), TextOf(Repeat("word ", 100), maxLength: 52));
            Check.Same(50, TextOf(Repeat("ab", 300), maxLength: 50).Length);
            Check.Same("hello there [goblin] my good", TextOf("hello there [goblin] my good friend", maxLength: 21), "key words are free and stay whole");
            return Done;
        }

        [Test("removes emotes by position, counting emoji as one character")]
        public static Task Emotes()
        {
            Check.Same("😀  hi", Words.RemoveEmotes("😀 Kappa hi", "25:2-6"));
            Check.Same("", TextOf("Kappa Kappa", emotes: "25:0-4,6-10"));
            Check.Same("hi", TextOf("Kappa hi LUL", emotes: "25:0-4/425618:9-11"));
            Check.Same("hi", TextOf("Cheer100 Kappa hi", emotes: "25:9-13", bits: 100));
            Check.Same("Kappa hi", TextOf("Kappa hi", emotes: "25:0-4", stripEmotes: false));
            return Done;
        }

        [Test("blocks whole words, including accents, leetspeak and stretching")]
        public static Task Blocked()
        {
            var words = new[] { "badword", "two words" };
            foreach (var text in new[] { "a badword here", "BÀDWORD", "b4dw0rd", "baaadword!", "say two words" }) Check.True(Words.ContainsBlocked(text, words), text);
            foreach (var text in new[] { "badwording", "fine", "two other words" }) Check.True(!Words.ContainsBlocked(text, words), text);
            Check.True(!Words.ContainsBlocked("hello", new[] { "", "  " }), "empty words block nothing");
            var time = Stopwatch.StartNew();
            Words.ContainsBlocked(Repeat("a", 500), new[] { "aaaaaaaaaaaab" });
            Check.True(time.ElapsedMilliseconds < 500, "spam must not make matching slow");
            // Short words must not swallow innocent ones.
            foreach (var text in new[] { "as you wish", "i have 455 points", "class" }) Check.True(!Words.ContainsBlocked(text, new[] { "ass" }), text);
            foreach (var text in new[] { "ass", "asssss", "@ss", "a$$" }) Check.True(Words.ContainsBlocked(text, new[] { "ass" }), text);
            return Done;
        }
    }
}

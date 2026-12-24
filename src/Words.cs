// Turns a raw cheer into something safe and pleasant to read aloud.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

namespace CheerTts
{
    /// <summary>A piece of a message that one voice says.</summary>
    sealed class Phrase
    {
        public VoiceSettings Voice; // null until a key word chooses one
        public string Style = "";
        public string Text = "";
    }

    static class Words
    {
        const int MaxParts = 12; // each one is made separately, so one cheer can't ask for hundreds
        const RegexOptions AnyCase = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;

        static readonly Regex Brackets = new Regex(@"(\[[^\[\]]*\])"); // splitting by this puts "[...]" at every odd position
        static readonly Regex Spaces = new Regex(@"[\s\uFEFF]+"); // some apps add that invisible one when copying
        static readonly Regex SoundTag = new Regex(@"^[a-z][a-z ,'-]{0,38}\z", AnyCase);
        static readonly Regex Repeats = new Regex(@"([\uD800-\uDBFF][\uDC00-\uDFFF]|.)\1{4,}");
        static readonly Regex Links = new Regex(
            @"(?:(?<![a-z0-9_])https?://|(?<![a-z0-9_])www\.)\S+" +
            @"|(?<![a-z0-9_])(?:[a-z0-9-]+\.)+(?:com|net|org|gg|tv|io|co|ly|me|xyz|ru|live|link|be|app|dev|info|shop)(?![a-z0-9_])(?:/\S*)?", AnyCase);

        /// <summary>Whole characters, so an emoji counts as one.</summary>
        public static List<string> Characters(string text)
        {
            var characters = new List<string>(text.Length);
            for (var i = 0; i < text.Length; i++)
            {
                var length = char.IsSurrogatePair(text, i) ? 2 : 1;
                characters.Add(text.Substring(i, length));
                i += length - 1;
            }
            return characters;
        }

        public static string Shorten(string text, int length)
        {
            return string.Concat(Characters(text).Take(length));
        }

        public static string OneSpace(string text)
        {
            return Spaces.Replace(text, " ");
        }

        /// <summary>Takes out [key words] and [sound tags], leaving only the words of the message.</summary>
        public static string StripTags(string text)
        {
            return OneSpace(Regex.Replace(text, @"\[[^\]]*\]", " ")).Trim();
        }

        /// <summary>Fills in {name}, {bits} and {message}.</summary>
        public static string FillTemplate(string template, string name, int bits, string message)
        {
            if (bits == 1) template = Regex.Replace(template, @"\{bits\} bits(?![A-Za-z0-9_])", "{bits} bit");
            var filled = Regex.Replace(template, @"\{(name|bits|message)\}", match =>
                match.Value == "{name}" ? name : match.Value == "{bits}" ? bits.ToString("N0", CultureInfo.InvariantCulture) : message);
            return OneSpace(filled).Trim();
        }

        /// <summary>Twitch says where the emotes are, counted in whole characters.</summary>
        public static string RemoveEmotes(string text, string positions)
        {
            if (string.IsNullOrEmpty(positions)) return text;
            var characters = Characters(text);
            foreach (Match range in Regex.Matches(positions, @"(?<=[:,])([0-9]{1,6})-([0-9]{1,6})"))
            {
                var end = Math.Min(int.Parse(range.Groups[2].Value), characters.Count - 1);
                for (var i = int.Parse(range.Groups[1].Value); i <= end; i++) characters[i] = "";
            }
            return string.Concat(characters);
        }

        // Twitch's standard cheermotes. Channels can add their own, which are worked out from the bits total.
        static readonly HashSet<string> Cheermotes = new HashSet<string>((
            "cheer cheerwhal biblethump corgo uni showlove party seemsgood pride kappa frankerz heyguys dansgame elegiggle trihard " +
            "kreygasm 4head swiftrage notlikethis failfish vohiyo pjsalt mrdestructoid bday ripcheer shamrock doodlecheer bitboss " +
            "streamlabs muxy holidaycheer goal anon charity").Split(' '));

        /// <summary>"Cheer100 hello" gives "hello". The amounts always add up to the bits Twitch says were cheered.</summary>
        public static string RemoveCheermotes(string text, int bits)
        {
            var parts = Regex.Split(text, @"(\s+)");
            var found = parts
                .Select((part, index) => new { index, match = Regex.Match(part, @"^([a-z0-9]*[a-z])([1-9][0-9]{0,6})\z", AnyCase) })
                .Where(part => part.match.Success)
                .Select(part => new { part.index, amount = int.Parse(part.match.Groups[2].Value), known = Cheermotes.Contains(part.match.Groups[1].Value.ToLowerInvariant()) })
                // Known names first, then the biggest amounts, so "mp3" or "ps5" in the message is left alone.
                .OrderByDescending(part => part.known).ThenByDescending(part => part.amount);
            var left = bits;
            foreach (var part in found)
            {
                if (part.amount > left) continue;
                left -= part.amount;
                parts[part.index] = "";
            }
            return string.Concat(parts);
        }

        /// <summary>How a key word is stored and compared, so "[Evil  King]" matches "evil king".</summary>
        public static string CleanPhrase(string text)
        {
            return Shorten(Regex.Replace(Normalize(text ?? "", NormalizationForm.FormKC).ToLowerInvariant(), @"[\[\],\s\uFEFF]+", " ").Trim(), 40).Trim();
        }

        static string Normalize(string text, NormalizationForm form)
        {
            try
            {
                return text.Normalize(form);
            }
            catch (ArgumentException)
            {
                return text; // it has characters that Unicode doesn't allow
            }
        }

        /// <summary>What "[...]" switches to: one of the streamer's voices, a style, or null for neither.</summary>
        static Phrase ReadKeyWord(string inside, IEnumerable<VoiceSettings> voices)
        {
            var phrase = CleanPhrase(inside);
            var voice = phrase == "" ? null : voices.FirstOrDefault(v => v.Phrases.Contains(phrase));
            if (voice != null) return new Phrase { Voice = voice };
            var style = Style.Resolve(phrase);
            return style == null ? null : new Phrase { Style = style };
        }

        static string Inside(string brackets)
        {
            return brackets.Substring(1, brackets.Length - 2);
        }

        /// <summary>
        /// Cuts "one [goblin] two [king] three" into parts. Each key word changes the text after it, up to the next one.
        /// A style ("[whisper]") keeps the voice, and a new voice goes back to its own style.
        /// </summary>
        /// <param name="voices">The voices whose key words may be used, or null for no key words at all.</param>
        public static List<Phrase> SplitAtKeyWords(string text, IList<VoiceSettings> voices)
        {
            var parts = new List<Phrase> { new Phrase() };
            var pieces = Brackets.Split(text);
            for (var i = 0; i < pieces.Length; i++)
            {
                var part = parts[parts.Count - 1];
                var found = voices != null && i % 2 == 1 ? ReadKeyWord(Inside(pieces[i]), voices) : null;
                if (found == null)
                {
                    part.Text += pieces[i];
                    continue;
                }
                // Key words right next to each other work together, like "[goblin] [whisper] hi".
                if (StripTags(part.Text) != "")
                {
                    if (parts.Count >= MaxParts) continue;
                    part = new Phrase { Voice = part.Voice, Style = found.Voice != null ? "" : part.Style };
                    parts.Add(part);
                }
                if (found.Voice != null) part.Voice = found.Voice;
                else part.Style = found.Style;
            }
            foreach (var part in parts) part.Text = OneSpace(part.Text).Trim();
            return parts;
        }

        static bool IsEmoji(int code)
        {
            return (code >= 0x1F000 && code <= 0x1FBFF) || (code >= 0x2600 && code <= 0x27BF) || (code >= 0x2300 && code <= 0x23FF) ||
                (code >= 0x2B00 && code <= 0x2BFF) || code == 0xA9 || code == 0xAE || code == 0x203C || code == 0x2049 || code == 0x2122;
        }

        /// <summary>False for things like "..." that a voice can't say.</summary>
        public static bool IsSpeakable(string text)
        {
            return Characters(StripTags(text)).Any(c => c == "?" || c == "!" || HasWords(c) || (!char.IsSurrogate(c, 0) || c.Length == 2) && IsEmoji(char.ConvertToUtf32(c, 0)));
        }

        public static bool HasWords(string text)
        {
            for (var i = 0; i < text.Length; i++) if (char.IsLetter(text, i) || char.IsNumber(text, i)) return true;
            return false;
        }

        /// <summary>Invisible, reserved and control characters become spaces. The one that joins emoji together stays.</summary>
        static string RemoveInvisible(string text)
        {
            var output = new StringBuilder(text.Length);
            foreach (var c in Characters(text))
            {
                var kind = CharUnicodeInfo.GetUnicodeCategory(c, 0);
                var invisible = kind == UnicodeCategory.Control || kind == UnicodeCategory.Format || kind == UnicodeCategory.PrivateUse || kind == UnicodeCategory.OtherNotAssigned;
                // Windows may not know the newest emoji yet, so they look unassigned.
                output.Append(!invisible || c == "\u200d" || (c.Length == 2 && IsEmoji(char.ConvertToUtf32(c, 0))) ? c : " ");
            }
            return output.ToString();
        }

        /// <summary>Gives "" when there's nothing to say. [Key words] stay in, and so do [sound tags] with allowTags.</summary>
        /// <param name="voices">The voices whose key words viewers may use, or null if they may not use any.</param>
        public static string PrepareMessage(string raw, IList<VoiceSettings> voices, int bits = 0, string emotes = "", bool stripEmotes = true, int maxLength = 300, bool allowTags = false)
        {
            var cleaned = OneSpace(RemoveInvisible(RemoveCheermotes(stripEmotes ? RemoveEmotes(raw, emotes) : raw, bits)));
            var pieces = Brackets.Split(cleaned);
            for (var i = 0; i < pieces.Length; i++)
            {
                if (i % 2 == 1)
                {
                    var inside = Inside(pieces[i]);
                    var keep = (voices != null && ReadKeyWord(inside, voices) != null) || (allowTags && SoundTag.IsMatch(inside));
                    if (!keep) pieces[i] = " ";
                }
                else
                {
                    pieces[i] = Repeats.Replace(Regex.Replace(Links.Replace(pieces[i], " "), @"[<>{}\[\]]", " "), "$1$1$1"); // "aaaaaaaaaa" gives "aaa"
                }
            }
            var text = CutAtWord(OneSpace(string.Concat(pieces)).Trim(), maxLength);
            return IsSpeakable(text) ? text : "";
        }

        /// <summary>[Key words] don't count towards the length and are never cut in half.</summary>
        static string CutAtWord(string text, int maxLength)
        {
            var left = maxLength;
            var kept = "";
            var pieces = Brackets.Split(text);
            for (var i = 0; i < pieces.Length; i++)
            {
                var length = Characters(pieces[i]).Count;
                if (i % 2 == 1 || length <= left)
                {
                    kept += pieces[i];
                    if (i % 2 == 0) left -= length;
                    continue;
                }
                var cut = Shorten(pieces[i], left);
                var lastSpace = cut.LastIndexOf(' ');
                return (kept + (lastSpace > left * 0.6 || kept != "" ? cut.Substring(0, Math.Max(0, lastSpace)) : cut)).Trim();
            }
            return kept.Trim();
        }

        const string LeetFrom = "013457@$!";
        const string LeetTo = "oieastasi";

        static string Fold(string text)
        {
            return Regex.Replace(Normalize(text, NormalizationForm.FormKD), @"\p{M}", "").ToLowerInvariant();
        }

        /// <summary>Only words that also contain letters, so "455" stays a number. A "!" counts only mid-word.</summary>
        static string Unleet(string text)
        {
            return Regex.Replace(text, @"\S+", word => !Regex.IsMatch(word.Value, "[a-z]") ? word.Value
                : Regex.Replace(word.Value, @"[013457@$]|!(?=[a-z])", c => LeetTo[LeetFrom.IndexOf(c.Value[0])].ToString()));
        }

        /// <summary>Whole-word match that also catches accents, l33t spelling and streeetched letters.</summary>
        public static bool ContainsBlocked(string text, IEnumerable<string> words)
        {
            var plain = Fold(text);
            var versions = new[] { plain, Unleet(plain) };
            return words.Any(entry =>
            {
                var letters = Characters(Fold(entry).Trim());
                if (letters.Count == 0) return false;
                // Each letter may repeat, but never fewer times than in the word itself.
                var pattern = new StringBuilder(@"(?<![\p{L}\p{N}])");
                for (var i = 0; i < letters.Count;)
                {
                    var count = letters.Skip(i).TakeWhile(letter => letter == letters[i]).Count();
                    pattern.Append("(?:").Append(Regex.Escape(letters[i])).Append("){").Append(count).Append(",}");
                    i += count;
                }
                pattern.Append(@"(?![\p{L}\p{N}])");
                return versions.Any(version => Regex.IsMatch(version, pattern.ToString()));
            });
        }

        /// <summary>Rough speaking time, used when the voice app doesn't tell us how long it will talk.</summary>
        public static double EstimateSpeechMs(string text)
        {
            return Math.Max(1200, 500 + Characters(text).Count * 68);
        }
    }
}

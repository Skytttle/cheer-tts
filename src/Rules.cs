// Checks for settings. Each one tidies a value from the dashboard or the settings file, or returns null to refuse it.

using System;
using System.Linq;
using System.Text.RegularExpressions;

namespace CheerTts
{
    [AttributeUsage(AttributeTargets.Field)]
    abstract class Rule : Attribute
    {
        public abstract object Clean(object value);
    }

    sealed class FlagRule : Rule
    {
        public override object Clean(object value) { return value as bool?; }
    }

    sealed class TextRule : Rule
    {
        readonly int longest;
        public TextRule(int longest) { this.longest = longest; }
        public override object Clean(object value)
        {
            var text = value as string;
            return text == null ? null : text.Trim().Length > longest ? text.Trim().Substring(0, longest) : text.Trim();
        }
    }

    sealed class NumberRule : Rule
    {
        readonly double least, most;
        public NumberRule(double least, double most) { this.least = least; this.most = most; }
        public override object Clean(object value)
        {
            var number = Json.ToNumber(value);
            return number == null || double.IsNaN(number.Value) ? null : (object)Math.Min(most, Math.Max(least, number.Value));
        }
    }

    sealed class WholeRule : Rule
    {
        readonly int least, most;
        public WholeRule(int least, int most) { this.least = least; this.most = most; }
        public override object Clean(object value)
        {
            var number = Json.ToNumber(value);
            return number == null || double.IsNaN(number.Value) ? null : (object)(int)Math.Floor(Math.Min(most, Math.Max(least, number.Value)) + 0.5);
        }
    }

    class PatternRule : Rule
    {
        readonly Regex pattern;
        public PatternRule(string pattern) { this.pattern = new Regex(pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant); }
        public override object Clean(object value)
        {
            var text = value as string;
            return text != null && pattern.IsMatch(text.Trim()) ? text.Trim() : null;
        }
    }

    sealed class ColorRule : PatternRule { public ColorRule() : base(@"^#[0-9a-f]{6}\z") { } }
    sealed class SocketAddressRule : PatternRule { public SocketAddressRule() : base(@"^wss?://\S+\z") { } }
    sealed class UploadRule : PatternRule { public UploadRule() : base(@"^([a-z0-9_-]+\.(png|gif|webp|jpg|mp3|wav|ogg))?\z") { } }

    sealed class OneOfRule : Rule
    {
        readonly string[] options;
        public OneOfRule(params string[] options) { this.options = options; }
        public override object Clean(object value) { return options.Contains(value as string) ? value : null; }
    }

    class ListRule : Rule
    {
        protected virtual string CleanItem(string item) { return item.Trim(); }
        protected virtual int Longest { get { return 1000; } }
        public override object Clean(object value)
        {
            var items = value as System.Collections.IEnumerable;
            return items == null || value is string ? null : items.OfType<string>().Select(CleanItem).Where(item => item != "").Distinct().Take(Longest).ToList();
        }
    }

    sealed class UserListRule : ListRule
    {
        protected override string CleanItem(string item) { return Regex.Replace(item.Trim(), "^@", "").ToLowerInvariant(); }
    }

    sealed class PhraseListRule : ListRule
    {
        protected override string CleanItem(string item) { return Words.CleanPhrase(item); }
        protected override int Longest { get { return 20; } }
    }

    sealed class ChannelRule : Rule
    {
        public override object Clean(object value)
        {
            var channel = Twitch.NormalizeChannel(value as string);
            return channel != "" || value as string == "" ? channel : null;
        }
    }

    sealed class SpokenRule : Rule
    {
        public override object Clean(object value)
        {
            var text = value as string;
            return text != null && text.Contains("{message}") ? new TextRule(200).Clean(text) : null;
        }
    }

    sealed class VoiceNameRule : Rule
    {
        public override object Clean(object value)
        {
            var name = Words.Shorten(Words.OneSpace(value as string ?? "").Trim(), 40);
            return name == "" ? null : name;
        }
    }

    sealed class VoiceSourceRule : Rule
    {
        public override object Clean(object value)
        {
            var provider = value.TextAt("provider");
            var id = value.TextAt("id");
            if (id == null || !new[] { "windows", "elevenlabs", "speakerbot" }.Contains(provider)) return null;
            return new VoiceSource { Provider = provider, Id = id.Length > 300 ? id.Substring(0, 300) : id };
        }
    }

    sealed class StyleRule : Rule
    {
        public override object Clean(object value)
        {
            var style = value as string;
            return style == "" || style == "random" ? style : Style.Resolve(style);
        }
    }
}

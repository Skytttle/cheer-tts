// Each style works three ways, depending on what the voice can do:
//   Tag                          acted out by ElevenLabs v3/v4 models, e.g. "[whispering] hello"
//   Stability, Drama, Speed      approximated on older ElevenLabs models by changing the voice sliders
//   Pitch, Rate                  approximated on Windows voices

using System;
using System.Collections.Generic;
using System.Linq;

namespace CheerTts
{
    sealed class Style
    {
        public readonly string Id, Label, Tag;
        public readonly double Stability, Drama, Speed, Pitch, Rate;

        Style(string id, string tag, double stability, double drama, double speed, double pitch, double rate)
        {
            Id = id;
            Label = char.ToUpperInvariant(id[0]) + id.Substring(1);
            Tag = tag;
            Stability = stability;
            Drama = drama;
            Speed = speed;
            Pitch = pitch;
            Rate = rate;
        }

        public static readonly Style[] All =
        {
            new Style("angry", "angry", 0.25, 0.7, 1.1, 0.7, 1.15),
            new Style("cheerful", "cheerful", 0.35, 0.5, 1.05, 1.3, 1.1),
            new Style("crying", "crying", 0.2, 0.6, 0.85, 1.4, 0.8),
            new Style("excited", "excited", 0.25, 0.7, 1.15, 1.4, 1.3),
            new Style("hopeful", "hopeful", 0.45, 0.35, 1, 1.15, 1),
            new Style("laughing", "laughing", 0.2, 0.7, 1.05, 1.35, 1.1),
            new Style("sad", "sad", 0.5, 0.4, 0.85, 0.75, 0.75),
            new Style("sarcastic", "sarcastic", 0.35, 0.6, 0.95, 0.9, 0.9),
            new Style("shouting", "shouting", 0.15, 0.9, 1.1, 1.1, 1.2),
            new Style("singing", "sings", 0.2, 0.8, 0.9, 1.5, 0.8),
            new Style("terrified", "terrified", 0.15, 0.8, 1.15, 1.7, 1.35),
            new Style("unfriendly", "annoyed", 0.5, 0.4, 0.95, 0.8, 0.95),
            new Style("whispering", "whispering", 0.6, 0.2, 0.85, 0.6, 0.8),
        };

        static readonly Dictionary<string, string> Aliases = new Dictionary<string, string>
        {
            { "cry", "crying" }, { "happy", "cheerful" }, { "laugh", "laughing" }, { "mad", "angry" }, { "scared", "terrified" },
            { "shout", "shouting" }, { "sing", "singing" }, { "whisper", "whispering" }, { "yell", "shouting" }, { "yelling", "shouting" },
        };

        static readonly Random Dice = new Random();

        /// <summary>The style with exactly this id, or null.</summary>
        public static Style Get(string id)
        {
            return All.FirstOrDefault(style => style.Id == id);
        }

        /// <summary>"shout" gives "shouting", "random" gives any style, and anything else gives null.</summary>
        public static string Resolve(string name)
        {
            var key = (name ?? "").Trim().ToLowerInvariant();
            if (key == "random") return All[Dice.Next(All.Length)].Id;
            string full;
            if (Aliases.TryGetValue(key, out full)) return full;
            return Get(key) != null ? key : null;
        }
    }
}

// Reads and writes JSON. Names are "camelCase" in JSON and "PascalCase" in C#.

using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Web;
using System.Web.Script.Serialization;

namespace CheerTts
{
    static class Json
    {
        /// <summary>Gives dictionaries, arrays, strings, numbers and booleans. Throws FormatException if it isn't JSON.</summary>
        public static object Parse(string text)
        {
            if (string.IsNullOrWhiteSpace(text)) throw new FormatException("There's nothing here.");
            try
            {
                return new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.DeserializeObject(text);
            }
            catch (Exception error)
            {
                throw new FormatException("That isn't JSON.", error);
            }
        }

        public static string Write(object value, bool indented = false)
        {
            var output = new StringBuilder();
            Write(output, value, indented ? "\n" : null);
            return output.ToString();
        }

        /// <summary>The value called <paramref name="name"/>, or null if there isn't one.</summary>
        public static object At(this object json, string name)
        {
            var map = json as IDictionary<string, object>;
            object value;
            return map != null && map.TryGetValue(name, out value) ? value : null;
        }

        public static string TextAt(this object json, string name)
        {
            return json.At(name) as string;
        }

        public static bool FlagAt(this object json, string name)
        {
            return json.At(name) as bool? ?? false;
        }

        public static double? NumberAt(this object json, string name)
        {
            return ToNumber(json.At(name));
        }

        public static object[] ListAt(this object json, string name)
        {
            return json.At(name) as object[] ?? new object[0];
        }

        public static double? ToNumber(object value)
        {
            if (value is int || value is long || value is decimal || value is double) return Convert.ToDouble(value, CultureInfo.InvariantCulture);
            return null;
        }

        public static string CamelCase(string name)
        {
            return char.ToLowerInvariant(name[0]) + name.Substring(1);
        }

        static void Write(StringBuilder output, object value, string line)
        {
            if (value == null) output.Append("null");
            else if (value is string) output.Append(HttpUtility.JavaScriptStringEncode((string)value, true));
            else if (value is bool) output.Append((bool)value ? "true" : "false");
            else if (value is double) output.Append(((double)value).ToString("R", CultureInfo.InvariantCulture));
            else if (value.GetType().IsPrimitive || value is decimal) output.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
            else if (value is IDictionary<string, object>) WriteMany(output, '{', '}', ((IDictionary<string, object>)value).ToList(), line, (pair, next) => WritePair(output, pair.Key, pair.Value, next));
            else if (value is IEnumerable) WriteMany(output, '[', ']', ((IEnumerable)value).Cast<object>().ToList(), line, (item, next) => Write(output, item, next));
            else WriteMany(output, '{', '}', Members(value), line, (pair, next) => WritePair(output, CamelCase(pair.Key), pair.Value, next));
        }

        static List<KeyValuePair<string, object>> Members(object value)
        {
            var type = value.GetType();
            const BindingFlags all = BindingFlags.Public | BindingFlags.Instance;
            return type.GetFields(all).Select(field => new KeyValuePair<string, object>(field.Name, field.GetValue(value)))
                .Concat(type.GetProperties(all).Select(property => new KeyValuePair<string, object>(property.Name, property.GetValue(value, null))))
                .ToList();
        }

        static void WritePair(StringBuilder output, string name, object value, string line)
        {
            Write(output, name, null);
            output.Append(line == null ? ":" : ": ");
            Write(output, value, line);
        }

        static void WriteMany<T>(StringBuilder output, char open, char close, List<T> items, string line, Action<T, string> write)
        {
            var inner = line == null ? null : line + "  ";
            output.Append(open);
            for (var i = 0; i < items.Count; i++)
            {
                if (i > 0) output.Append(',');
                output.Append(inner);
                write(items[i], inner);
            }
            if (items.Count > 0) output.Append(line);
            output.Append(close);
        }
    }
}

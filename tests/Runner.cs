// Runs every [Test]. Each one gets its own thread, so they can all run at the same time.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace CheerTts.Tests
{
    [AttributeUsage(AttributeTargets.Method)]
    sealed class TestAttribute : Attribute
    {
        public readonly string Name;
        public TestAttribute(string name) { Name = name; }
    }

    static class Runner
    {
        /// <summary>To run only some tests, give a part of their names.</summary>
        static int Main(string[] arguments)
        {
            Program.AllowConnections();
            Console.SetError(TextWriter.Null); // the bot writes problems there, and tests cause plenty
            var tests = Assembly.GetExecutingAssembly().GetTypes().SelectMany(type => type.GetMethods())
                .Select(method => new { method, test = (TestAttribute)Attribute.GetCustomAttribute(method, typeof(TestAttribute)) })
                .Where(item => item.test != null && item.test.Name.IndexOf(arguments.FirstOrDefault() ?? "", StringComparison.OrdinalIgnoreCase) >= 0).ToList();
            var failed = 0;
            var total = Stopwatch.StartNew();
            using (var free = new Semaphore(Math.Max(2, Environment.ProcessorCount / 2), int.MaxValue))
            {
                var threads = tests.Select(item => new Thread(() =>
                {
                    free.WaitOne();
                    var problem = Run(item.method);
                    free.Release();
                    lock (tests)
                    {
                        if (problem != null) failed++;
                        Console.WriteLine((problem == null ? "  ok    " : "  FAIL  ") + item.test.Name + (problem == null ? "" : "\n" + problem));
                    }
                }) { IsBackground = true }).ToList();
                threads.ForEach(thread => thread.Start());
                threads.ForEach(thread => thread.Join());
            }
            Console.WriteLine("\n" + (tests.Count - failed) + " passed, " + failed + " failed, " + (total.ElapsedMilliseconds / 1000.0).ToString("0.0") + " seconds");
            return failed == 0 && tests.Count > 0 ? 0 : 1;
        }

        static Exception Run(MethodInfo test)
        {
            try
            {
                Loop.Run(async () =>
                {
                    var running = (Task)test.Invoke(null, null);
                    if (await Task.WhenAny(running, Task.Delay(30000)) != running) throw new Exception("It took more than 30 seconds.");
                    await running;
                });
                return null;
            }
            catch (Exception error)
            {
                return error.GetBaseException();
            }
        }
    }

    static class Check
    {
        public static object[] List(params object[] items)
        {
            return items;
        }

        /// <summary>Compares anything by its JSON.</summary>
        public static void Same(object expected, object actual, string what = "")
        {
            string wanted = Json.Write(expected), got = Json.Write(actual);
            if (wanted != got) throw new Exception(what + "\n    expected " + wanted + "\n    but got  " + got);
        }

        public static void True(bool condition, string what)
        {
            if (!condition) throw new Exception("Not true: " + what);
        }

        public static void Matches(string pattern, string text)
        {
            if (!Regex.IsMatch(text ?? "", pattern)) throw new Exception("\"" + text + "\" doesn't match " + pattern);
        }

        public static async Task Refused(string pattern, Task task)
        {
            string message;
            try
            {
                await task;
                message = null;
            }
            catch (Exception error)
            {
                message = error.Message;
            }
            if (message == null) throw new Exception("It should have been refused: " + pattern);
            Matches(pattern, message);
        }

        public static async Task Until(Func<bool> condition, string what)
        {
            var time = Stopwatch.StartNew();
            while (!condition())
            {
                if (time.ElapsedMilliseconds > 8000) throw new Exception("Timed out waiting for: " + what);
                await Task.Delay(10);
            }
        }
    }
}

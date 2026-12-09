using System;
namespace Pp
{
    public class Clock
    {
        public string Stamp()
        {
#if NET10_0_OR_GREATER
            return Modern();
#else
            return Legacy();
#endif
        }
        private string Modern() { return "modern"; }
        private string Legacy() { return "legacy"; }
    }
    public static class Program { public static void Main() { Console.WriteLine(new Clock().Stamp()); } }
}

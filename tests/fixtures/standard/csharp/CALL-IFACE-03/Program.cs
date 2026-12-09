using System;
namespace Dup2
{
    public interface IReader { string Read(); }
    public interface IScanner { string Read(); }
    public class Device : IReader, IScanner
    {
        string IReader.Read() { return Helper("reader"); }
        string IScanner.Read() { return Other("scanner"); }
        private string Helper(string s) { return s; }
        private string Other(string s) { return s; }
    }
    public static class Program
    {
        public static void Main()
        {
            IReader r = new Device();
            IScanner s = new Device();
            Console.WriteLine(r.Read() + s.Read());
        }
    }
}

using System;
namespace Dim
{
    public interface ILogger { void Log(string m) { Console.WriteLine("default " + m); } }
    public class ConsoleLogger : ILogger { }
    public static class Program
    {
        public static void Main() { ILogger l = new ConsoleLogger(); l.Log("x"); }
    }
}

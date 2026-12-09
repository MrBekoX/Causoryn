using System;
namespace Ovl
{
    public class Printer
    {
        public void Print(int n) { Console.WriteLine("int " + n); }
        public void Print(string s) { Console.WriteLine("string " + s); }
        public void Print(object o) { Console.WriteLine("object"); }
    }
    public static class Program
    {
        public static void Main() { var p = new Printer(); p.Print(1); p.Print("a"); p.Print(2.5); }
    }
}

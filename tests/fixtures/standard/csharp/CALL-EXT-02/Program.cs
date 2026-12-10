using System;
namespace Ext2
{
    public class Box { public string Show(int x) { return "instance"; } }
    public static class BoxExtensions
    {
        public static string Show(this Box b, int x) { return "ext-int"; }
        public static string Show(this Box b, string x) { return "ext-string"; }
    }
    public static class Program
    {
        public static void Main()
        {
            Box b = new Box();
            Console.WriteLine(b.Show(1) + b.Show("s"));
        }
    }
}

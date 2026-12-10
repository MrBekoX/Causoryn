using System;
namespace Hide
{
    public class B { public string Id() { return "B"; } }
    public class D : B { public new string Id() { return "D"; } }
    public static class Program
    {
        public static void Main()
        {
            D d = new D();
            B b = d;
            Console.WriteLine(b.Id() + d.Id());
        }
    }
}

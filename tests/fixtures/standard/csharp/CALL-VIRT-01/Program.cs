using System;
namespace Shapes
{
    public class Shape { public virtual string Name() { return "shape"; } }
    public class Circle : Shape { public override string Name() { return "circle"; } }
    public class Report
    {
        public string Describe(Shape s) { return s.Name(); }
    }
    public static class Program
    {
        public static void Main() { Console.WriteLine(new Report().Describe(new Circle())); }
    }
}

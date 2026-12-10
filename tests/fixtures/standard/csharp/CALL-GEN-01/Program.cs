using System;
using System.Collections.Generic;
namespace Gen
{
    public class Box<T>
    {
        private readonly T _v;
        public Box(T v) { _v = v; }
        public T Get() { return _v; }
    }
    public static class Util
    {
        public static T Id<T>(T x) { return x; }
        public static List<T> Many<T>(T x, int n) { var l = new List<T>(); for (int i = 0; i < n; i++) l.Add(x); return l; }
    }
    public static class Program
    {
        public static void Main()
        {
            var b = new Box<int>(Util.Id<int>(3));
            Console.WriteLine(b.Get() + Util.Many("a", 2).Count);
        }
    }
}

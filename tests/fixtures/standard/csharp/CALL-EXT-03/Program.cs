using System;
using System.Collections.Generic;
using System.Linq;
namespace Ext3
{
    public static class ListExt
    {
        public static int Total(this IEnumerable<int> xs) { return xs.Sum(); }
    }
    public static class Program
    {
        public static void Main()
        {
            var xs = new List<int> { 1, 2, 3 };
            Console.WriteLine(ListExt.Total(xs) + xs.Total());
        }
    }
}

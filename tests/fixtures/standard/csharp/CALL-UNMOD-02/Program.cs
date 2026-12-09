using System;
namespace Fld
{
    public class Cache
    {
        private static readonly string Key = Compute();
        private readonly int _size = Size();
        public event Action Changed;
        private static string Compute() { return "k"; }
        private static int Size() { return 4; }
        public void Touch() { Changed?.Invoke(); Notify(); }
        private void Notify() { }
    }
}

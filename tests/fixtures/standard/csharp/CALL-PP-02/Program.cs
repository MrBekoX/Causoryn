using System;
namespace Pp2
{
    public class Worker
    {
        public void Run()
        {
#if DEBUG
            Trace("start");
#endif
            Work();
        }
        private void Trace(string m) { Console.WriteLine(m); }
        private void Work() { }
    }
}

using System;
namespace Dup
{
    public interface IRunner { void Run(); }
    public class Worker : IRunner
    {
        void IRunner.Run() { Console.WriteLine("explicit"); }
        public void Run() { Console.WriteLine("public"); }
    }
    public static class Program
    {
        public static void Main()
        {
            Worker w = new Worker();
            w.Run();
            ((IRunner)w).Run();
        }
    }
}

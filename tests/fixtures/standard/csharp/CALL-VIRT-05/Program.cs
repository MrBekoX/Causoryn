using System;
namespace Tpl
{
    public abstract class Job
    {
        public void Run() { Prepare(); Execute(); }
        protected virtual void Prepare() { Console.WriteLine("prepare"); }
        protected abstract void Execute();
    }
    public class Import : Job
    {
        protected override void Prepare() { Console.WriteLine("import-prepare"); }
        protected override void Execute() { Console.WriteLine("import"); }
    }
    public static class Program { public static void Main() { new Import().Run(); } }
}

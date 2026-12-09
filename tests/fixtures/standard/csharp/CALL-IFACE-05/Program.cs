using System;
namespace Inh
{
    public interface IStore { void Save(); }
    public class BaseStore { public void Save() { Console.WriteLine("base save"); } }
    public class FileStore : BaseStore, IStore { }
    public static class Program
    {
        public static void Main() { FileStore f = new FileStore(); f.Save(); IStore s = f; s.Save(); }
    }
}

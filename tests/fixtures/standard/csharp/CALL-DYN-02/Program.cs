using System;
namespace Dyn2
{
    public class Handler
    {
        public void Handle(int x) { Console.WriteLine("int"); }
        public void Handle(string s) { Console.WriteLine("string"); }
        public void Dispatch(dynamic payload) { Handle(payload); }
    }
}

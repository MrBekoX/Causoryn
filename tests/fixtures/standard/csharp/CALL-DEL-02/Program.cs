using System;
using System.Collections.Generic;
namespace Lam
{
    public class Pipeline
    {
        public List<string> Run(List<int> xs)
        {
            var res = new List<string>();
            xs.ForEach(x => res.Add(Render(x)));
            Action a = () => Log("done");
            a();
            return res;
        }
        private string Render(int x) { return x.ToString(); }
        private void Log(string m) { Console.WriteLine(m); }
    }
}

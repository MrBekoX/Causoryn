using System;
namespace Loc2
{
    public class Reports
    {
        public string Daily()
        {
            return Format("d");
            string Format(string s) { return "daily:" + Prefix() + s; }
        }
        public string Weekly()
        {
            return Format("w");
            string Format(string s) { return "weekly:" + Suffix() + s; }
        }
        private string Prefix() { return "p"; }
        private string Suffix() { return "s"; }
    }
}

using System;
namespace Prop
{
    public class Settings
    {
        private static readonly string Default;
        static Settings() { Default = Load(); }
        private static string Load() { return "d"; }
        private string _v;
        public string Value { get { return Fetch(); } set { Store(value); } }
        public string Upper => Fetch().ToUpperInvariant();
        private string Fetch() { return _v ?? Default; }
        private void Store(string v) { _v = v; }
    }
}

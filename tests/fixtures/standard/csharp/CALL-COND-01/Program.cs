using System;
using System.Text;
namespace Flu
{
    public class Builder
    {
        private readonly StringBuilder _sb;
        public Builder() { _sb = new StringBuilder(); }
        public Builder Add(string s) { _sb.Append(s); return this; }
        public Builder Sep() { _sb.Append(','); return this; }
        public string Build() { return _sb.ToString(); }
    }
    public class Use
    {
        public string Make(Builder b) { return b?.Add("a").Sep().Add("b").Build(); }
    }
}

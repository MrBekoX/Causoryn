using System;
using System.Text.RegularExpressions;
namespace Sg
{
    public partial class Validator
    {
        [GeneratedRegex("^[a-z]+$")]
        private static partial Regex Lower();
        public bool Check(string s) { return Lower().IsMatch(s); }
    }
    public static class Program { public static void Main() { Console.WriteLine(new Validator().Check("abc")); } }
}

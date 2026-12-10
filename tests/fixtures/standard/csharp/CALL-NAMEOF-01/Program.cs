using System;
namespace Nm
{
    public class Validator
    {
        public void Check(string arg)
        {
            if (arg == null) throw new ArgumentNullException(nameof(arg));
            Log(typeof(Validator).Name);
        }
        private void Log(string s) { }
    }
}

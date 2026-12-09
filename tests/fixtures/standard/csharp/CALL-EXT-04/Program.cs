using System;
using System.Collections.Generic;
using System.Linq;
namespace Linq1
{
    public class Repo
    {
        public List<string> Names(IEnumerable<int> ids)
        {
            return ids.Where(i => i > 0).Select(i => Format(i)).ToList();
        }
        private string Format(int i) { return "#" + i; }
    }
}

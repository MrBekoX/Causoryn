using System;
using System.Threading.Tasks;
namespace Asy
{
    public class Client
    {
        public async Task<string> Fetch(string url)
        {
            string body = await Download(url);
            return await Task.Run(() => Clean(body));
        }
        private Task<string> Download(string url) { return Task.FromResult(url); }
        private string Clean(string s) { return s.Trim(); }
    }
}

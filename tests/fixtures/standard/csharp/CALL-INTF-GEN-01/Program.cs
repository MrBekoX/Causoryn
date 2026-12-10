using System;
using System.Collections.Generic;
namespace Gi
{
    public interface IHandler<T> { void Handle(T message); }
    public class StringHandler : IHandler<string> { public void Handle(string message) { Console.WriteLine(message); } }
    public class Bus
    {
        private readonly List<IHandler<string>> _handlers;
        public Bus() { _handlers = new List<IHandler<string>>(); }
        public void Subscribe(IHandler<string> h) { _handlers.Add(h); }
        public void Publish(string m) { foreach (var h in _handlers) h.Handle(m); }
    }
}

using System;
namespace Mail
{
    public interface ISender { void Send(string to); }
    public class SmtpSender : ISender { public void Send(string to) { Console.WriteLine("smtp " + to); } }
    public class Notifier
    {
        private readonly ISender _sender;
        public Notifier(ISender sender) { _sender = sender; }
        public void Notify(string who) { _sender.Send(who); }
    }
    public static class Program { public static void Main() { new Notifier(new SmtpSender()).Notify("a"); } }
}

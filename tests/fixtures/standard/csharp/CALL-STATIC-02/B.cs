namespace Two
{
    public class Stamp
    {
        public long Make() { return Clock.Now(); }
        public static long Make2() { return Clock.Now() + new Stamp().Make(); }
    }
}

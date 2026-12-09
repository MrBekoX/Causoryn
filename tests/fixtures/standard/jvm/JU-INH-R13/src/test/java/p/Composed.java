package p;
public class Composed {
  private static class Priv { @MyTest void a() { Sut.work(); } }
  class Inn { @MyTest void b() { Sut.work(); } }
  static class Stat { @MyTest void c() { Sut.work(); } }
  @MyTest void d() { Sut.work(); }
}

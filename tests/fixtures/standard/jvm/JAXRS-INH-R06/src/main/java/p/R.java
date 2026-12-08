package p;
import jakarta.ws.rs.*;
import jakarta.ws.rs.core.*;
public class R implements Api {
  @Consumes("text/plain") public String c() { return ""; }
  public String d(@Context String u) { return ""; }
  @Deprecated public String e() { return ""; }
  public String f(@DefaultValue("1") int a) { return ""; }
}

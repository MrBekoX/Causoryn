package p;
@jakarta.ws.rs.Path("/r")
public class R {
  @jakarta.ws.rs.GET @jakarta.ws.rs.Path("/x") public String x() { return ""; }
}

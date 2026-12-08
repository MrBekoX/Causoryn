package p;
import jakarta.ws.rs.*;

public class Outer {
  @Path("/n")
  public static class Inner {
    @GET @Path("/x") public String x() { return ""; }
  }
}

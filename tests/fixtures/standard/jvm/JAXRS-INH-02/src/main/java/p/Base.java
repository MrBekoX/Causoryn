package p;
import jakarta.ws.rs.*;

public class Base {
  @GET @Path("/x") public String x() { return ""; }
}

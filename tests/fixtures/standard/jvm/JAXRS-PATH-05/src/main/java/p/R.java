package p;
import jakarta.ws.rs.*;

public class R {
  @GET @Path("/x") public String x() { return ""; }
}

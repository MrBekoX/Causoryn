package p;
import jakarta.ws.rs.*;

@Path("")
public class R {
  @GET public String x() { return ""; }
}

package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R {
  @GET public String list() { return ""; }
  @POST public String create() { return ""; }
}

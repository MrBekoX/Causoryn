package p;
import jakarta.ws.rs.*;

public class S {
  @GET @Path("z") public String z() { return ""; }
}

package p;
import jakarta.ws.rs.*;

@Path("/api")
public interface Api {
  @GET @Path("/x") String x();
}

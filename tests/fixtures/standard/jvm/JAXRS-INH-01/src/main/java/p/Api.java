package p;
import jakarta.ws.rs.*;

public interface Api {
  @GET @Path("/x") String x();
}

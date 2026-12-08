package p
import io.kotest.core.spec.style.*

class S : AnnotationSpec() {
  @BeforeEach fun setup() { }
  @Test fun one() { }
  @Test fun two() { }
}

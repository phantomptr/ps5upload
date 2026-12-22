/* What SQLite needs from libc that a console's own library might not have.
 *
 * SQLite 3.55 tests a double's sign with signbit(), which <math.h> turns into a call to __signbit.
 * One import the console cannot resolve stops the whole helper from starting, so it is answered
 * here and never looked up. Hidden: other code keeps the system's. */
__attribute__((visibility("hidden"))) int __signbit(double x);
int __signbit(double x) { return __builtin_signbit(x) != 0; }

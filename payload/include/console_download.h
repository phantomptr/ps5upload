#ifndef PS5UPLOAD_CONSOLE_DOWNLOAD_H
#define PS5UPLOAD_CONSOLE_DOWNLOAD_H

/* Registers JOB_OP_CONSOLE_DOWNLOAD: the helper downloads a link into a console folder
 * ("Download to PS5", console_download.c). */
void console_download_register(void);

/* The helper is stopping (an update, a restart): downloads stopped by it keep their pieces to be
 * continued, instead of being discarded like a user's cancel. Call before the AVA1 server stops. */
void console_download_stopping(void);

#endif

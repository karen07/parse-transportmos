export function createLocationRequest({ geolocation, secure, status, onLocation }) {
    let generation = 0;
    let pending = false;
    function cancel() {
        ++generation;
        pending = false;
        status(null);
    }
    function toggle() {
        if (pending) {
            cancel();
            return;
        }
        if (!secure) {
            status('locationInsecure');
            return;
        }
        if (!geolocation || typeof geolocation.getCurrentPosition !== 'function') {
            status('locationUnsupported');
            return;
        }
        const token = ++generation;
        pending = true;
        status('locationPending');
        const finish = (callback) => (value) => {
            if (!pending || token !== generation) return;
            pending = false;
            callback(value);
        };
        const success = finish(({ coords }) => {
            const { latitude, longitude, accuracy } = coords;
            if (
                !Number.isFinite(latitude) ||
                Math.abs(latitude) > 90 ||
                !Number.isFinite(longitude) ||
                Math.abs(longitude) > 180 ||
                !Number.isFinite(accuracy) ||
                accuracy < 0
            ) {
                status('locationUnavailable');
                return;
            }
            status('locationFound', { meters: Math.ceil(accuracy) });
            onLocation({ lat: latitude, lng: longitude, accuracy });
        });
        const failure = finish((error) => {
            status(
                { 1: 'locationDenied', 2: 'locationUnavailable', 3: 'locationTimeout' }[
                    error.code
                ] || 'locationUnavailable',
            );
        });
        try {
            geolocation.getCurrentPosition(success, failure, {
                enableHighAccuracy: true,
                maximumAge: 0,
                timeout: 15000,
            });
        } catch (error) {
            failure({ code: error.name === 'SecurityError' ? 1 : 2 });
        }
    }
    return { toggle, cancel };
}
